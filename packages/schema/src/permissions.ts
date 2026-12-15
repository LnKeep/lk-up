/**
 * Permission matrix (plan 4.1, 5.5, 5.11). One file, applied by the server on write (when an
 * op is applied), on read (pull / bootstrap / ws / blobs / search) and repeated in the UI.
 *
 * Pure and row-based: every decision is a function of the actor, the entity, the row and,
 * for dependent rows, the parent row supplied through `ReadContext`. No database access here;
 * `readFilter()` is the SQL-side counterpart for bulk queries.
 *
 * Roles (plan 4.1):
 * - operator: assets and locations of their sites; work orders assigned to them; requests they
 *   reported themselves (and may report new ones); comments, transitions and attachments only on
 *   rows they can read; no inventory; no persons except themselves; only their own memberships.
 * - technician: everything in their sites except server-only tables; reports requests; reads PM
 *   schedules (contracts §24).
 * - manager: everything in their sites; may also write reference data, adjust stock, triage
 *   requests (contracts §22) and plan PM schedules (contracts §24).
 * - checklist answers (contracts §24): whoever may update the work order answers its checklist
 *   (an operator only on a work order assigned to them).
 * - admin: everything in their sites, plus cross-site admin tables (org, site, person,
 *   membership). Server-only tables are managed through dedicated admin endpoints, never sync.
 *   Contracts §81.1: a manager also sets `weekly_capacity_min` (and nothing else) on a person who
 *   is a member of a site where they are a manager.
 * - everyone: their own notifications, read-only except `read_at` (contracts §25); only the
 *   server creates them. Categories are read by everyone and written by managers and up
 *   (contracts §28).
 * - downtime (contracts §29, §173): read by whoever reads the asset's site; every role records a stop
 *   in their sites (an operator only as themselves) and an operator ends any stop of their sites
 *   (only `ended_at` and `note`); technicians and up edit any; managers and up delete.
 * - documents (contracts §27): everyone of a site reads its general documents with their
 *   revisions and links (operators too); technicians and up add documents, upload revisions and
 *   link or pin them; managers delete documents. A restricted document (contracts §50) lives on
 *   the server only: nobody reads it, its revisions, links or files through sync or `/blobs`
 *   (admins included); `canOpenRestricted` decides who opens it through the server's own routes.
 * - components (contracts §37): technicians and up read the component instances of their sites
 *   and their installation records (operators: none, like inventory); technicians and up create
 *   and update instances (install, replace, remove) and append records; managers and up delete
 *   an instance or retract a record.
 * - meters (contracts §38): read by technicians and up in their sites (operators never);
 *   written by managers and up; a reading is appended by technicians and up on a meter they read
 *   and retracted by managers and up; readings are read with their meter.
 * - helpers, labour and cost (contracts §40): a helper (`work_order.helper_ids`) reads the work
 *   order and, like the assignee, moves its status, writes cause and action and answers the
 *   checklist (an operator helper within `OPERATOR_WO_FIELDS`). A labour entry or an additional
 *   cost is appended by whoever may update the work order — the time of the assignee, a helper
 *   or oneself; managers and up for anyone — and retracted by managers and up; both are read
 *   with the work order.
 * - parts (contracts §35): the catalog, "fits that machine" rows and the site's storeroom are read
 *   by technicians and up in their sites (operators: no inventory, plan 4.1); managers and up
 *   write parts and compatibility; the storeroom is created by the server only (an instance-signed
 *   op, decision 3), renamed by managers, deleted by nobody. Movements stay as phase 1 has them.
 * - storerooms (contracts §100): a manager at the site adds, edits and removes storerooms (the
 *   default and one with stock are kept by invariants) and sets a part's limits in a storeroom
 *   (`part_storeroom_limits`, read like `part_site_limits`); a `transfer` movement is a manager's
 *   at each half's site (technicians append only consumption and return).
 * - reservations (contracts §105.7): `part_reservation` is read like the movements (a viewer or
 *   technician and up at the row's site; operators never) and created, changed and released by a
 *   technician and up at the row's site — the people who issue; the work order decides nothing here.
 * - org-wide parts (contracts §76): a part with `site_id` null is one record for every site, read
 *   by whoever reads parts at some site (a viewer or technician and up somewhere; operators never)
 *   and written by a manager of any site, like an org-wide procedure; making a site's part
 *   org-wide needs the manager there too. Its movements are decided by the role at the
 *   movement's site and its compatibility rows by the asset's site, as for any part.
 * - parts tidy-up (contracts §94): an org-wide part's limits at a site (`part_site_limits`) are
 *   read like its compatibility rows (technicians, viewers and up at the row's site) and written by
 *   a manager there. A merge is plain part, compatibility, component and movement ops, each
 *   decided by its own rule — so it needs a manager at every site it touches.
 * - custom fields (contracts §41): the definitions are read by everyone (operators see asset
 *   details too) and written by administrators; a value is read with its parent record and
 *   created, updated or deleted by whoever may update that record (an operator only on a work
 *   order assigned to them).
 * - procedures (contracts §53): a site's procedures are read by technicians and up of that site,
 *   an org-wide one (`site_id` null) by every technician and up; operators only those the manager
 *   switched to **Operator check** (contracts §170.3, `operator_check`: a site's in its site, an
 *   org-wide one wherever they hold a role), otherwise they see only the copy on their work order.
 *   Managers and up write them: a site's one a manager of that site, an org-wide one any manager.
 * - inspections (contracts §170.3): a check an operator ran from the scan is read by every role at
 *   its site and appended as oneself by operators and up (a viewer never); it is never updated, and
 *   a manager or an admin retracts a wrong one. It is no work order: the work order rules are
 *   untouched, so reading checks reads no colleague's work.
 * - failure codes (contracts §55): org-wide reference data like categories, read by everyone and
 *   written by managers and up; a work order's three codes follow the work order's rules (an
 *   operator writes them on a work order assigned to them, within `OPERATOR_WO_FIELDS`).
 * - rounds (contracts §62): a work order's extra assets (`work_order_asset`) are read with the work
 *   order and written by whoever may update it, like its checklist answers; an operator (assigned
 *   or helping) only skips and unskips (`skipped_reason`) — the list of assets is the planner's.
 * - saved views (contracts §56): a person's own list views, like notifications — read, created,
 *   updated and deleted by their owner only, whatever the role (operators too); nobody else,
 *   admins included, ever reads or writes another person's view, and a view never changes owner.
 * - timers (contracts §64): read with the work order; a person starts and stops their own timer
 *   on a work order they may log their own time on (whoever may update it), and stops it on one
 *   they can still read; managers and up stop anyone's (`started_at: null` and nothing else). A
 *   timer stays with its work order and person and is never deleted.
 * - viewer (contracts §68.1): reads like a technician in their sites and writes nothing except
 *   the rows that are theirs whatever the role — their own notifications (read marks), their own
 *   saved views and their own person row's personal fields. No restricted documents.
 * - per-site roles (contracts §68.2): a person has one membership per site, and each site has its
 *   own role. A site-scoped row is decided by the role at its site (`roleAt`), a dependent row by
 *   its parent's site, a move to another site needs the right role at both; org-wide rows
 *   (`org`, categories, failure codes, custom field definitions, an org-wide procedure) and the
 *   admin tables use the highest role (`Actor.role`). An admin is admin at every site of theirs.
 * - teams (contracts §69): read like a procedure — a viewer or technician and up at the team's
 *   site, an org-wide team (`site_id` null) by whoever reads like a technician at some site; an
 *   operator reads only the teams they are a member of (in their sites, or org-wide). Written by
 *   a manager at the team's site, an org-wide one by a manager of any site (like categories). A
 *   deleted team stays readable (the names on old work orders). A work order's `team_id` is
 *   written by whoever may change its `assignee_id` (not an operator: outside
 *   `OPERATOR_WO_FIELDS`), a schedule's by its managers.
 * - work order templates (contracts §77): read exactly like a procedure — a viewer or technician
 *   and up at the template's site, an org-wide one (`site_id` null) by whoever reads like a
 *   technician at some site; operators never. Written by a manager at the template's site, an
 *   org-wide one by a manager of any site. A work order's `template_id` is written with its
 *   create (outside `OPERATOR_WO_FIELDS`); the authority keeps it from changing afterwards.
 * - approvals (contracts §78.2): read with the work order; `requested` appended by whoever may move
 *   its status, `approved` / `rejected` by a manager or an admin at its site, else
 *   `approval_not_allowed`. Configurable hold reasons (§78.5): an org-wide one read by everyone, a
 *   site's by any role there; written by a manager at the site, an org-wide one by any manager. A
 *   work order's `hold_reason_def_id` goes with `hold_reason` (`OPERATOR_WO_FIELDS`).
 * - work order import (contracts §82): `external_ref`, `reported_at` and `import_file`
 *   (`WO_IMPORT_FIELDS`) are written only by a manager and up at the work order's site — a create
 *   that sets one, or an update that names one; otherwise the work order's rules are unchanged.
 * - quick fix (contracts §166.1, §166.4): a work order created `done` with `quick_fix: true` is the
 *   mechanic's own record of a finished repair — the create is allowed only when `assignee_id` is
 *   the actor (an operator or a viewer creates none); the flag is set at the create and never
 *   by an update (the update schema omits it).
 * - vendors (contracts §84): read exactly like a procedure — a viewer or technician and up at the
 *   vendor's site, an org-wide one (`site_id` null) by whoever reads like a technician at some
 *   site; operators never. Written by a manager at the vendor's site, an org-wide one by a manager
 *   of any site. An asset's or a part's `vendor_id` follows the asset's or the part's own rules.
 * - vendor prices and documents (contracts §101.3): a part's offer from a vendor (`vendor_part`)
 *   and a vendor's document (`vendor_document`) are read and written exactly like a vendor, by the
 *   role at the row's own `site_id` (the offer's scope, the vendor's scope); an org-wide row by the
 *   highest role. A document's file (`attachment_link` on `vendor_document`) is read with it and
 *   appended or retracted only by whoever may update it.
 * - purchase orders (contracts §103.5): a PO and its lines read like inventory — viewers,
 *   technicians and up at the row's site, operators never. A technician at the site creates drafts
 *   and, while the PO is `draft` or `submitted`, edits it (`PO_TECHNICIAN_FIELDS`) and its lines
 *   and moves it among draft / submitted / approved / cancelled; a manager or an admin writes
 *   everything. Nobody writes `auto: true` (the server's rule passes it as an instance op). An
 *   approval (`po_approval`) is read with its PO; `requested` by whoever may submit it, `approved`
 *   / `rejected` by a manager or an admin at the PO's site, else `po_approval_not_allowed`. Files on
 *   a PO by whoever may update it.
 * - GL codes and budgets (contracts §122.7): a GL code (`gl_code`) is read like a vendor — a site's by
 *   the role at its site, an org-wide one (`site_id` null) by whoever reads like a technician at
 *   some site — and written by a manager at its site, an org-wide one by an administrator only
 *   (review M4); never deleted by anyone (a code is deactivated). A category's `gl_code_id` (the map
 *   to an account) is written by administrators only. A site's budget (`budget`, `site_id` always
 *   set) is read like inventory (technicians, viewers and up at its site) and written, moved and
 *   deleted by a manager at its site. The other two `gl_code_id` columns follow their rows' rules.
 * - configurable downtime reasons (contracts §86.1, the §78.5 pattern): an org-wide one read by
 *   everyone, a site's by any role there (an operator's stop dialog lists it); written by a manager
 *   at the site, an org-wide one by any manager. A stop's `reason_def_id` is written with its create
 *   (every role) or by whoever may update the stop (not an operator: outside
 *   `OPERATOR_DOWNTIME_FIELDS`).
 * - asset templates (contracts §85): read and written exactly like work order templates.
 * - the machine's pinned note (contracts §153.2): `asset.machine_note` is read with the asset by
 *   every role of the site; a technician at the site writes it (an update whose patch names it and
 *   holds nothing outside `MACHINE_NOTE_FIELDS`); everything else on an asset is a manager's.
 * - floor plan pins (contracts §102.6): read like the location — every role at the site — and
 *   written by a manager at the site, like the location; the plan image (`location.plan_blob_sha`)
 *   and the asset's purchase columns (§102.1) follow the location's and the asset's own rules.
 * - skills and certifications (contracts §87): a skill is reference data under §68.3, read by
 *   everyone of its site (an org-wide one by everyone, like a category — an operator sees the
 *   skills of their certificates and work orders) and written by a manager at its site, an
 *   org-wide one by a manager of any site. A person's certification is read by the person and by
 *   the managers and admins of a site the person belongs to (the role at that site, `roleAt`),
 *   and written by those managers and admins only (an admin anywhere); it never changes owner.
 *   Its scans (`attachment_link` on `person_certification`) are read and written with it. A work
 *   order's or a schedule's `required_skill_ids` follow the record's own rules (outside
 *   `OPERATOR_WO_FIELDS`).
 * - scan confirmation (contracts §89): a `scan_confirmation` is read with its work order and
 *   appended by whoever may update the work order (the person at the machine, an operator on a
 *   work order assigned to them or they help on); a confirmation by hand (`manual`) only by a
 *   manager and up at the work order's site; retracted by managers and up. A work order's or a
 *   schedule's `require_scan` is set by managers and up (a technician may not change it, an
 *   operator never writes it: outside `OPERATOR_WO_FIELDS`).
 * - shifts (contracts §88): a site's shifts are read by everyone of the site (operators and
 *   viewers too: when they work); its roster lines (`shift_assignment`) by technicians and up and
 *   viewers of the site, an operator only their own lines. Both are written by managers and up at
 *   the site (decided by the role there); neither ever moves to another site.
 * - saved reports and dashboards (contracts §91.2): their owner's — read by the owner whatever
 *   their role, and, when `shared`, by a manager or an admin at the row's site (an org-wide one,
 *   `site_id` null, by a manager or an admin of any site). Written (created, updated, deleted) by
 *   the owner only, and only while they are a manager or an admin at the row's site (any site for
 *   an org-wide one); a row never changes owner. A shared row is read by its readers, never
 *   written by them (they save a copy of their own).
 * - work order links (contracts §97.1): a `wo_link` is read only by someone who reads both of its
 *   work orders (`from_id` and `to_id`); appended by a technician and up at the `from` work order's
 *   site who reads both; retracted (Unlink) by its author or a manager there, who reads both.
 *   Operators and viewers never link.
 * - contractors (contracts §99): a person of kind `contractor` is made by the server for one
 *   contractor link — read by the person, admins and anyone with a role at `contractor_site_id`,
 *   written by no node (the instance's ops pass past this matrix). The server's signer node acts
 *   for them as a **confined actor** (`Actor.confined_to`, a work order id): the operator's rules
 *   on that one work order, which counts as one they work on; writes are only its update and the
 *   appends of its transitions, comments, attachments and checklist answers; reads only it and the
 *   rows read through it.
 * - tools (contracts §106.3): a `tool` row and its checkouts are read by every role of their site
 *   (operators and viewers see who has a tool), a check-in with the checkout it closes. A tool is
 *   made and changed by managers and up at its site. A checkout is appended by technicians and up
 *   for any person, by an operator only for themselves; a check-in by technicians and up on any
 *   checkout, by an operator only on one they hold; both retracted by managers and up. Viewers
 *   never write them.
 * - the requester's answer (contracts §107): a `request_feedback` row is read by its author and the
 *   managers and admins of its site (by the role there) — never by technicians, operators or
 *   viewers who did not write it; appended by the request's reporter as themselves, or by a
 *   **survey actor** (`Actor.survey_of`, a request id: an anonymous requester answering through
 *   the emailed link, signed by the server's signer node), which writes that one answer and
 *   reads nothing. Nobody retracts an answer.
 * - count sessions (contracts §104.3): a `stock_count` and its lines are read like the storeroom
 *   (technicians, viewers and up at the site; operators none). Managers and up start, close and
 *   cancel a session (never delete one); technicians and up append count lines, managers and up
 *   retract them; a `count` movement is a manager's (technicians keep consumption and return).
 * - custom roles (contracts §118): a person's membership may name a custom role — its base role minus
 *   switches. `Actor.site_switches` lists, per site, the capabilities turned off there; `canWrite` is
 *   the base rule (`baseWrite`, everything above) and then `takeAway`, in one place, which can only
 *   refuse what the base rule allowed (so `can(custom, x) ⇒ can(base, x)`). Reads never look at the
 *   switches: `canRead`, `readFilter`, `canOpenRestricted` and `canReadBlob` are the base role's.
 *   A switch never applies to an admin.
 * - a person without a site (contracts §127.1): the registry keeps the role of a person whose last
 *   membership was deleted, with no sites (`site_ids: []`). Such an actor reads their own `person`
 *   row and nothing else — no org-wide row, no reference list, no notification, no restricted
 *   document, whatever the kept role (an ex-admin included) — in `canRead`, `readFilter` and
 *   `canOpenRestricted` alike (and so in `visibleEntityIds` and `canReadBlob`). It is the device's
 *   one positive signal that it is signed in as someone with no site. The write side is §118.3.
 *   A contractor link, a survey link and a station always carry the site they act in.
 */

import {
  DELETE_SWITCH_ENTITIES,
  FINISHED_WO_MOVE_FIELDS,
  isRoleSwitch,
  ROLE_SWITCHES,
  type RoleSwitch,
  SWITCH_OFFERED,
  SWITCH_PHRASES,
} from "./custom-roles.ts";
import type { SqlValue } from "./driver.ts";
import { PO_TECHNICIAN_FIELDS, PO_TECHNICIAN_FROM, PO_TECHNICIAN_TO } from "./purchasing.ts";
import { type EntityName, isEntityName, TABLES } from "./registry.ts";
import { MOVEMENT_REASONS, type PoStatus, ROLES } from "./tables/index.ts";
import { OPERATOR_DOWNTIME_FIELDS } from "./zod/downtime.ts";
import type { MovementReason, Role } from "./zod/enums.ts";
import { RECIPIENT_NOTIFICATION_FIELDS } from "./zod/notifications.ts";
import {
  CONTRACTOR_PERSON_FIELDS,
  MANAGER_PERSON_FIELDS,
  SELF_PERSON_FIELDS,
} from "./zod/people.ts";
import {
  REMARK_ANSWER_FIELDS,
  REPORTER_REMARK_FIELDS,
  REPORTER_REQUEST_FIELDS,
  REQUEST_TAKE_FIELDS,
  REQUEST_TRIAGE_FIELDS,
} from "./zod/requests.ts";
import { OPERATOR_WO_FIELDS, WO_IMPORT_FIELDS } from "./zod/work.ts";

export type { Role };
export { ROLES };

export interface Actor {
  person_id: string;
  /**
   * The highest role among the person's memberships (a person has one membership per site, plan
   * 4.4): org-wide decisions, and every site's role when `site_roles` is absent.
   */
  role: Role;
  /** Sites the session's memberships cover. */
  site_ids: readonly string[];
  /**
   * Contracts §68.2: site id → the role of the person's membership there. Optional so a
   * single-role actor (an old fixture, the system actor) stays valid: when absent, or silent
   * about a site, that site has `role`.
   */
  site_roles?: Readonly<Record<string, Role>>;
  /**
   * Contracts §99.3: a work order id — the actor (a contractor acting through a link, signed by
   * the server's signer node) may read and write that one work order and its dependent rows, and
   * nothing else. Absent for everyone else.
   */
  confined_to?: string;
  /**
   * Contracts §107.2: a request id — the actor (an anonymous requester answering «Did it help?»
   * through an emailed link, signed by the signer node) may append that request's answer and
   * nothing else, and reads nothing. Absent for everyone else.
   */
  survey_of?: string;
  /**
   * Contracts §118.3: site id → the capabilities (`ROLE_SWITCHES`) a custom role takes away there.
   * Absent, or silent about a site, = none; omitted when no site has a key, so an actor without
   * custom roles is the actor of before. Only `canWrite` reads it, only to refuse (never to grant);
   * it never applies to an admin.
   */
  site_switches?: Readonly<Record<string, readonly RoleSwitch[]>>;
}

export type WriteAction = "create" | "update" | "append" | "delete" | "retract";
export type Row = Readonly<Record<string, unknown>>;
export type Decision = { ok: true } | { ok: false; reason: string };

export interface ReadContext {
  /** Resolves the parent row of a dependent row (comment on a work order, transition of a WO). */
  parent?: (entity: EntityName, id: string) => Row | undefined;
  /** Site ids a person belongs to; lets technicians and managers see colleagues of their sites. */
  personSites?: (personId: string) => readonly string[];
}

/** What an operator may change on a round's asset (contracts §62): the skip, and the stamp. */
export const OPERATOR_ROUND_FIELDS = ["skipped_reason", "updated_at"] as const;

/**
 * What a technician may change on an asset (contracts §153.2): the pinned note, and the stamp.
 * The patch has to name `machine_note`; the stamp alone is a manager's write like any other.
 */
export const MACHINE_NOTE_FIELDS = ["machine_note", "updated_at"] as const;

const ADMIN_TABLES: ReadonlySet<EntityName> = new Set(["org", "site", "person", "membership"]);
const TECHNICIAN_MOVEMENT_REASONS: ReadonlySet<MovementReason> = new Set(["consumption", "return"]);

const ok: Decision = { ok: true };
const deny = (reason: string): Decision => ({ ok: false, reason });

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function inSites(actor: Actor, siteId: unknown): boolean {
  return typeof siteId === "string" && actor.site_ids.includes(siteId);
}

/** Whether a saved report or a dashboard is shared (a boolean column: `true`, or `1` from SQL). */
function isShared(row: Row): boolean {
  return row.shared === true || row.shared === 1;
}

/** Whether a request row is an operator's remark (contracts §165): an absent `kind` is a request. */
export function isRemark(row: Row): boolean {
  return row.kind === "remark";
}

/** The roles at a site that read its floor-only remarks (contracts §165.2): not managers, not viewers. */
const FLOOR_ONLY_READERS: ReadonlySet<Role> = new Set(["operator", "technician", "admin"]);

/**
 * Whether a request row is a floor-only remark (contracts §165.2): `floor_only` is a boolean
 * column (`true`, or `1` from SQL), and only a remark can carry it. Managers and viewers never read
 * one; operators, technicians and administrators do.
 */
export function isFloorOnlyRemark(row: Row): boolean {
  return isRemark(row) && (row.floor_only === true || row.floor_only === 1);
}

/**
 * Whether a procedure row carries the manager's switch **Operator check** (contracts §170.2): a
 * boolean column (`true`, or `1` from SQL). The site's operators read exactly such procedures.
 */
export function isOperatorCheck(row: Row): boolean {
  return row.operator_check === true || row.operator_check === 1;
}

/** Whether `personId` is one of the work order's helpers (`helper_ids`, contracts §40). */
export function isHelper(row: Row, personId: string): boolean {
  const ids = row.helper_ids;
  return Array.isArray(ids) && ids.includes(personId);
}

/** Whether `personId` is one of the team's members (`member_ids`, contracts §69). */
export function isTeamMember(row: Row, personId: string): boolean {
  const ids = row.member_ids;
  return Array.isArray(ids) && ids.includes(personId);
}

/** The assignee or a helper of the work order: who works on it besides the technicians. */
function worksOn(row: Row, personId: string): boolean {
  return row.assignee_id === personId || isHelper(row, personId);
}

/**
 * `worksOn` for the actor (contracts §99.3): a confined actor also works on the work order it is
 * confined to.
 */
function actorWorksOn(actor: Actor, row: Row): boolean {
  return (
    worksOn(row, actor.person_id) ||
    (actor.confined_to !== undefined && str(row.id) === actor.confined_to)
  );
}

/**
 * Dependent entities read through their parent (`canRead`'s parent case): what a confined actor
 * reads besides its work order, when the parent chain ends at it (contracts §99.3).
 */
const READ_THROUGH_PARENT: ReadonlySet<EntityName> = new Set([
  "wo_status_transition",
  "comment",
  "attachment_link",
  "checklist_result",
  "document_revision",
  "document_link",
  "installation_record",
  "meter_reading",
  "labor_entry",
  "additional_cost",
  "work_timer",
  "custom_field_value",
  "work_order_asset",
  "approval",
  "scan_confirmation",
  "po_approval",
]);

/** Contracts §99.3: what a confined actor may append on its work order. */
export const CONFINED_APPENDS: ReadonlySet<EntityName> = new Set([
  "wo_status_transition",
  "comment",
  "attachment_link",
  "checklist_result",
]);

/**
 * Whether a confined actor may read this row at all (contracts §99.3): its work order, and the
 * dependent rows read through a parent (the parent's own check follows). Everything else no.
 */
function confinedMayRead(actor: Actor, entity: EntityName, row: Row): boolean {
  if (actor.confined_to === undefined) return true;
  if (entity === "work_order") return str(row.id) === actor.confined_to;
  return READ_THROUGH_PARENT.has(entity);
}

/**
 * A confined actor's write outside its reach (contracts §99.3), or null: only the update of its
 * work order and the appends of `CONFINED_APPENDS` whose parent is that work order.
 */
function confinedWriteRefusal(
  actor: Actor,
  entity: EntityName,
  action: WriteAction,
  row: Row,
): Decision | null {
  const workOrderId = actor.confined_to;
  if (workOrderId === undefined) return null;
  if (entity === "work_order") {
    if (action !== "update") return deny(`a contractor link may not ${action} work orders`);
    return str(row.id) === workOrderId
      ? null
      : deny("a contractor link writes only its own work order");
  }
  if (!CONFINED_APPENDS.has(entity)) return deny(`a contractor link may not ${action} ${entity}`);
  if (action !== "append") return deny(`a contractor link may not ${action} ${entity}`);
  const ref = TABLES[entity].parent;
  if (!ref) return deny(`a contractor link may not ${action} ${entity}`);
  const parentEntity = "entity" in ref ? ref.entity : str(row[ref.entityColumn]);
  if (parentEntity !== "work_order" || str(row[ref.idColumn]) !== workOrderId)
    return deny("a contractor link writes only its own work order");
  return null;
}

/**
 * A survey actor's write (contracts §107.2), or null for everyone else: only the `request_feedback`
 * append of its own request, sent by email, as itself.
 */
function surveyWriteDecision(actor: Actor, entity: EntityName, action: WriteAction, row: Row) {
  if (actor.survey_of === undefined) return null;
  if (entity !== "request_feedback" || action !== "append")
    return deny(`a survey link may not ${action} ${entity}`);
  if (str(row.request_id) !== actor.survey_of)
    return deny("a survey link writes only its own answer");
  if (row.via !== "email" || row.by !== actor.person_id)
    return deny("a survey link answers by email, as itself");
  return inSites(actor, row.site_id) ? ok : deny(`${entity} row is outside the actor's sites`);
}

/**
 * Whether the actor is a manager or an admin at a site `personId` belongs to (contracts §87.1: who
 * reads and writes a person's certifications), by the role at each of the person's sites
 * (`ctx.personSites`; without it, nobody's).
 */
export function managesPerson(actor: Actor, personId: unknown, ctx: ReadContext = {}): boolean {
  if (typeof personId !== "string") return false;
  const sites = ctx.personSites?.(personId) ?? [];
  return sites.some((s) => roleAtLeast(roleAt(actor, s), "manager"));
}

/** Rank comparison by `ROLES` order (viewer < operator < technician < manager < admin). */
export function roleAtLeast(role: Role | null | undefined, minimum: Role): boolean {
  return role != null && ROLES.indexOf(role) >= ROLES.indexOf(minimum);
}

const atLeast = roleAtLeast;

/**
 * Whether a role reads a site's records like a technician (contracts §68.1): technicians and up,
 * and viewers; not operators (they see only their own work and requests, no inventory).
 */
export function readsLikeTechnician(role: Role | null | undefined): boolean {
  return role != null && role !== "operator";
}

/**
 * The actor's role at one site (contracts §68.2): null outside their sites; an admin is admin at
 * every site of theirs (admin is an organization role, a second, lower membership does not lower
 * them); otherwise that site's own role, never above the actor's highest role.
 */
export function roleAt(actor: Actor, siteId: unknown): Role | null {
  if (typeof siteId !== "string" || !actor.site_ids.includes(siteId)) return null;
  if (actor.role === "admin") return "admin";
  const own =
    actor.site_roles && Object.hasOwn(actor.site_roles, siteId)
      ? actor.site_roles[siteId]
      : undefined;
  if (own === undefined || !ROLES.includes(own)) return actor.role;
  return ROLES.indexOf(own) > ROLES.indexOf(actor.role) ? actor.role : own;
}

/**
 * The actor's sites grouped by their role there, in `site_ids` order (contracts §68.2); an actor
 * without sites is one empty group of `role`. One group = the single-role actor of before §68.
 */
export function siteRoleGroups(actor: Actor): Array<{ role: Role; site_ids: string[] }> {
  if (actor.site_ids.length === 0) return [{ role: actor.role, site_ids: [] }];
  const groups: Array<{ role: Role; site_ids: string[] }> = [];
  for (const site of actor.site_ids) {
    const role = roleAt(actor, site) ?? actor.role;
    const group = groups.find((g) => g.role === role);
    if (group) group.site_ids.push(site);
    else groups.push({ role, site_ids: [site] });
  }
  return groups;
}

/** Every role the actor holds somewhere (their highest alone when they have no site). */
function actorRoles(actor: Actor): Role[] {
  return siteRoleGroups(actor).map((g) => g.role);
}

/** Site of a row, per `TABLES[entity].siteColumn`; undefined when the entity is not site-scoped. */
function siteOf(entity: EntityName, row: Row): string | undefined {
  const column = TABLES[entity].siteColumn;
  return column ? str(row[column]) : undefined;
}

/** Parent row of a dependent row, via `TABLES[entity].parent` and `ctx.parent`. */
function parentOf(
  entity: EntityName,
  row: Row,
  ctx: ReadContext,
): { entity: EntityName; row: Row } | "unresolved" | undefined {
  const ref = TABLES[entity].parent;
  if (!ref) return undefined;
  const parentEntity = "entity" in ref ? ref.entity : str(row[ref.entityColumn]);
  const parentId = str(row[ref.idColumn]);
  if (!isEntityName(parentEntity) || !parentId) return undefined;
  if (!ctx.parent) return "unresolved";
  const parentRow = ctx.parent(parentEntity, parentId);
  return parentRow ? { entity: parentEntity, row: parentRow } : undefined;
}

// Read ----------------------------------------------------------------------------------------

/**
 * Whether `actor` may see `row` of `entity`. Server-only tables are never readable through
 * sync. Dependent rows (comment, wo_status_transition, attachment_link) need `ctx.parent`;
 * without it they are invisible (deny by default).
 */
export function canRead(
  actor: Actor,
  entity: EntityName,
  row: Row,
  ctx: ReadContext = {},
): boolean {
  const spec = TABLES[entity];
  if (!spec.syncable) return false;
  // Contracts §99.3: a contractor's link reads its work order and what is read through it.
  if (!confinedMayRead(actor, entity, row)) return false;
  // Contracts §107.2: a survey link reads nothing.
  if (actor.survey_of !== undefined) return false;
  // Contracts §127.1: a person without a site reads their own person row and nothing else.
  if (actor.site_ids.length === 0) return entity === "person" && row.id === actor.person_id;
  const admin = actor.role === "admin";
  // Contracts §68.2: a site-scoped row is read by the role at its site.
  const at = (siteId: unknown) => roleAt(actor, siteId);

  switch (entity) {
    case "org":
    case "category":
    case "failure_code":
    case "custom_field_def":
    // Contracts §118.1: every device needs its own switches; the names are not secret.
    case "custom_role":
      return true;
    case "hold_reason_def":
    case "downtime_reason_def":
      // Contracts §78.5, §86.1: an org-wide reason is read by everyone, like a category; a site's
      // by any role at that site (an operator's held work order shows its label, an operator's
      // stop dialog lists it).
      return row.site_id == null || at(row.site_id) !== null;
    case "site":
      return admin || inSites(actor, row.id);
    case "location":
    case "asset":
    // Contracts §102.6: a floor plan's pins, like the location.
    case "floor_plan_pin":
    case "downtime_event":
    case "shift":
    // Contracts §88.1: everyone of a site reads its shifts.
    case "tool":
    case "tool_checkout":
    // Contracts §106.3: everyone of a site reads its tools and who has them.
    case "inspection":
      // Contracts §170.3: every role at the site reads every check of it (an operator's included).
      return at(row.site_id) !== null;
    case "shift_assignment": {
      // Contracts §88.1: the roster like the people of a site; an operator reads their own lines.
      const role = at(row.site_id);
      if (role === null) return false;
      return role !== "operator" || row.person_id === actor.person_id;
    }
    case "work_order": {
      // Contracts §40: an operator also reads the work orders they help on.
      const role = at(row.site_id);
      if (role === null) return false;
      return role !== "operator" || actorWorksOn(actor, row);
    }
    case "request": {
      // Contracts §22: an operator sees what they reported; technicians and up (and viewers,
      // §68.1) every request of their sites (anonymous ones included).
      const role = at(row.site_id);
      if (role === null) return false;
      // Contracts §165.2: every role there reads a remark of its site — the operator's own
      // colleagues' too — except a floor-only one, which managers and viewers never read.
      if (isRemark(row)) return !isFloorOnlyRemark(row) || FLOOR_ONLY_READERS.has(role);
      return role !== "operator" || row.reporter_id === actor.person_id;
    }
    case "part":
      // Contracts §76.2: an org-wide part (`site_id IS NULL`) is read by whoever reads parts at
      // some site, like an org-wide procedure; a site's part by the role at its site.
      if (row.site_id == null) return actorRoles(actor).some(readsLikeTechnician);
      return readsLikeTechnician(at(row.site_id));
    case "inventory_movement":
    // Contracts §122.7: a site's budget, read like the movements (the money of its site).
    case "budget":
    case "part_compatibility":
    // Contracts §94.1: an org-wide part's limits at a site, read like its compatibility rows.
    case "part_site_limits":
    // Contracts §100.5: a part's limits in one storeroom, read like its site's.
    case "part_storeroom_limits":
    // Contracts §105.7: a work order's reservation, read like the movements.
    case "part_reservation":
    case "storeroom":
    // Contracts §103.5: purchase orders and their lines, like inventory.
    case "purchase_order":
    case "purchase_order_line":
    case "stock_count":
    case "stock_count_line":
    // Contracts §35 with the phase-1 movements: no inventory for operators (plan 4.1).
    case "pm_schedule":
    // Contracts §24: technicians and up see the schedules of their sites; operators do not.
    case "component_instance":
    // Contracts §37: technicians and up see the components of their sites; operators do not.
    case "meter":
      // Contracts §38: like schedules — technicians and up in their sites.
      return readsLikeTechnician(at(row.site_id));
    case "procedure": {
      // Contracts §53: technicians and up — a site's procedure in its site, an org-wide one
      // (`site_id IS NULL`) everywhere, like a category. An org-wide one is read by whoever reads
      // procedures at some site (§68.2). Contracts §170.3: an operator also reads those the manager
      // switched to **Operator check** — a site's in its site, an org-wide one wherever they hold a
      // role — and no other (the nav still has no Procedures for them).
      const flagged = isOperatorCheck(row);
      if (row.site_id == null) {
        const roles = actorRoles(actor);
        return roles.some(readsLikeTechnician) || (flagged && roles.length > 0);
      }
      const role = at(row.site_id);
      return readsLikeTechnician(role) || (flagged && role === "operator");
    }
    case "work_order_template":
    // Contracts §77.1: like a procedure.
    case "vendor":
    // Contracts §84.1: like a procedure.
    case "vendor_part":
    case "vendor_document":
    // Contracts §101.3: like a vendor, by the row's own scope.
    case "gl_code":
    // Contracts §122.7: like a vendor, by the row's own scope.
    case "asset_template":
      // Contracts §85.1: like a work order template.
      return row.site_id == null
        ? actorRoles(actor).some(readsLikeTechnician)
        : readsLikeTechnician(at(row.site_id));
    case "team": {
      // Contracts §69.1: like a procedure, and an operator reads the teams they are a member of
      // (in their sites, or org-wide).
      if (row.site_id == null) {
        return actorRoles(actor).some(readsLikeTechnician) || isTeamMember(row, actor.person_id);
      }
      const role = at(row.site_id);
      if (role === null) return false;
      return role !== "operator" || isTeamMember(row, actor.person_id);
    }
    case "skill":
      // Contracts §87.1: everyone of the skill's site; an org-wide one everyone, like a category.
      return row.site_id == null || at(row.site_id) !== null;
    case "person_certification":
      // Contracts §87.1: the person, and the managers and admins of a site the person belongs to.
      return row.person_id === actor.person_id || admin || managesPerson(actor, row.person_id, ctx);
    case "person": {
      if (row.id === actor.person_id || admin) return true;
      // Contracts §99.2: a contractor's name is read by anyone with a role at its site.
      if (row.kind === "contractor" && at(row.contractor_site_id) !== null) return true;
      // Colleagues of a shared site where the actor reads like a technician (operator sites do
      // not reveal colleagues, §68.2).
      const sites = ctx.personSites?.(str(row.id) ?? "") ?? [];
      return sites.some((s) => readsLikeTechnician(at(s)));
    }
    case "membership":
      if (admin || row.person_id === actor.person_id) return true;
      return readsLikeTechnician(at(row.site_id));
    case "notification":
      // Contracts §25: the recipient only, whatever the role (admins included).
      return typeof row.person_id === "string" && row.person_id === actor.person_id;
    case "saved_view":
      // Contracts §56: the owner only, whatever the role (admins included).
      return typeof row.person_id === "string" && row.person_id === actor.person_id;
    case "saved_report":
    case "dashboard":
      // Contracts §91.2: the owner, whatever the role; a shared one the managers and admins of its
      // site too (of any site when it covers all sites).
      if (typeof row.person_id === "string" && row.person_id === actor.person_id) return true;
      if (!isShared(row)) return false;
      return row.site_id == null
        ? actorRoles(actor).some((r) => atLeast(r, "manager"))
        : atLeast(at(row.site_id), "manager");
    case "document":
      // Contracts §27: general documents for everyone of the site; restricted ones (§50) are
      // opened through the server's routes only (`canOpenRestricted`), never read through sync.
      return at(row.site_id) !== null && row.access_class !== "restricted";
    case "wo_status_transition":
    case "comment":
    case "attachment_link":
    case "checklist_result":
    case "document_revision":
    case "document_link":
    case "installation_record":
    case "meter_reading":
    case "labor_entry":
    case "additional_cost":
    case "work_timer":
    case "custom_field_value":
    case "work_order_asset":
    // Contracts §78.2: whoever reads the work order reads its approvals.
    case "approval":
    // Contracts §103.4: whoever reads the purchase order reads its approvals.
    case "po_approval":
    // Contracts §108.6: the password confirmations of its signatures too.
    case "signature_proof":
    case "scan_confirmation":
    // Contracts §106.3: a check-in is read with the checkout it closes.
    case "tool_checkin": {
      const parent = parentOf(entity, row, ctx);
      if (!parent || parent === "unresolved") return false;
      return canRead(actor, parent.entity, parent.row, ctx);
    }
    case "request_feedback":
      // Contracts §107.2: its author while they keep a role at its site, and the managers and admins
      // of its site — never outside the person's sites, like every site-scoped row.
      return (
        (typeof row.by === "string" && row.by === actor.person_id && at(row.site_id) != null) ||
        atLeast(at(row.site_id), "manager")
      );
    case "wo_link": {
      // Contracts §97.1: a link shows only to someone who reads both work orders.
      const ends = linkEnds(row, ctx);
      return (
        ends !== null &&
        canRead(actor, "work_order", ends.from, ctx) &&
        canRead(actor, "work_order", ends.to, ctx)
      );
    }
    default:
      return false;
  }
}

/**
 * The two work orders of a link (contracts §97.1) through `ctx.parent`, or null when either is
 * not resolved (no context, or not in state): a link is then neither read nor written.
 */
function linkEnds(row: Row, ctx: ReadContext): { from: Row; to: Row } | null {
  const fromId = str(row.from_id);
  const toId = str(row.to_id);
  if (!fromId || !toId || !ctx.parent) return null;
  const from = ctx.parent("work_order", fromId);
  const to = ctx.parent("work_order", toId);
  return from && to ? { from, to } : null;
}

/** Ids of the rows the actor may see. Pure; the server feeds it query results. */
export function visibleEntityIds(
  actor: Actor,
  entity: EntityName,
  rows: readonly Row[],
  ctx: ReadContext = {},
): string[] {
  const ids: string[] = [];
  for (const row of rows) {
    const id = str(row.id) ?? str(row.op_id) ?? str(row.sha256);
    if (id && canRead(actor, entity, row, ctx)) ids.push(id);
  }
  return ids;
}

/**
 * A blob is readable when at least one attachment linking to it is (plan 5.11), or at least one
 * document revision holding it (contracts §27).
 */
export function canReadBlob(
  actor: Actor,
  links: readonly Row[],
  revisions: readonly Row[],
  ctx: ReadContext = {},
): boolean {
  return (
    links.some((link) => canRead(actor, "attachment_link", link, ctx)) ||
    revisions.some((revision) => canRead(actor, "document_revision", revision, ctx))
  );
}

/**
 * Whether a grant row (`document_grant`, contracts §50) is live for that document and person: not
 * revoked.
 */
export function isLiveGrant(grant: Row, documentId: string, personId: string): boolean {
  return (
    grant.document_id === documentId && grant.person_id === personId && grant.revoked_at == null
  );
}

/**
 * Who may open a restricted document through the server's restricted routes (contracts §50;
 * plan 4.1, 4.3 item 11): an admin always (org-wide, whatever the site); a technician or a manager
 * of the document's site (the role at that site, §68.2) with a live grant; an operator or a viewer
 * never. False for a document that is not
 * restricted (it is replica data, not this rule's) or that was deleted. Pure: the server hands in
 * the document row and the grant rows it holds for the document.
 */
export function canOpenRestricted(actor: Actor, document: Row, grants: readonly Row[]): boolean {
  if (document.access_class !== "restricted" || document.deleted_at != null) return false;
  const documentId = str(document.id);
  if (!documentId) return false;
  // Contracts §127.1: a person without a site opens nothing, an ex-admin included.
  if (actor.site_ids.length === 0) return false;
  if (actor.role === "admin") return true;
  // Contracts §68: the role at the document's site; operators and viewers never.
  const role = roleAt(actor, document.site_id);
  if (role !== "technician" && role !== "manager") return false;
  return grants.some((g) => isLiveGrant(g, documentId, actor.person_id));
}

/**
 * SQL-side counterpart of `canRead` for bulk queries (bootstrap snapshots, FTS, AI corpus).
 * - `none`: nothing visible (server-only tables, operator on inventory).
 * - `all`: no restriction.
 * - `where`: a fragment over the entity's own columns, `?` placeholders in `params` (a
 *   `wo_link`'s, contracts §97.1, reads its two work orders through `EXISTS` on `work_order`).
 * - `via-parent`: dependent entity; the server must join the parent and apply its filter.
 *   TODO(track A): build the join from `TABLES[entity].parent`; polymorphic parents
 *   (`entity` column) need one UNION branch per commentable entity.
 */
export type ReadFilter =
  | { kind: "none" }
  | { kind: "all" }
  | { kind: "where"; sql: string; params: SqlValue[] }
  | { kind: "via-parent"; parent: NonNullable<(typeof TABLES)[EntityName]["parent"]> };

export function readFilter(actor: Actor, entity: EntityName, alias = ""): ReadFilter {
  if (!TABLES[entity].syncable) return { kind: "none" };
  // Contracts §99.3: a confined actor reads its work order (at one of its sites) and the rows read
  // through a parent; nothing else.
  if (actor.confined_to !== undefined) return confinedFilter(actor, entity, alias);
  // Contracts §107.2: a survey link reads nothing.
  if (actor.survey_of !== undefined) return { kind: "none" };
  // Contracts §127.1: a person without a site reads their own person row and nothing else.
  if (actor.site_ids.length === 0)
    return entity === "person"
      ? { kind: "where", sql: `${alias ? `${alias}.id` : "id"} = ?`, params: [actor.person_id] }
      : { kind: "none" };
  // Contracts §97.1: both work orders readable — each by the actor's whole work order filter (the
  // OR over the site groups), so it is not one more per-group case.
  if (entity === "wo_link") return woLinkFilter(actor, alias);
  // Contracts §68.2: one filter per group of sites sharing a role, OR-ed; one group is the
  // single-role filter of before, unchanged.
  const parts = siteRoleGroups(actor).map((g) =>
    singleRoleFilter(actor.person_id, g.role, g.site_ids, entity, alias),
  );
  return anyOf(parts);
}

/** `readFilter` of a confined actor (contracts §99.3), ≡ `canRead` with `confinedMayRead`. */
function confinedFilter(actor: Actor, entity: EntityName, alias: string): ReadFilter {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  if (entity === "work_order") {
    const sites = [...actor.site_ids];
    const siteList = sites.length ? sites.map(() => "?").join(", ") : "NULL";
    return {
      kind: "where",
      sql: `${col("site_id")} IN (${siteList}) AND ${col("id")} = ?`,
      params: [...sites, actor.confined_to ?? ""],
    };
  }
  const parent = TABLES[entity].parent;
  return READ_THROUGH_PARENT.has(entity) && parent
    ? { kind: "via-parent", parent }
    : { kind: "none" };
}

/**
 * `readFilter` of `wo_link` (contracts §97.1): `EXISTS` a readable `work_order` with the link's
 * `from_id`, and one with its `to_id` — the work order filter of the same actor inside each.
 */
function woLinkFilter(actor: Actor, alias: string): ReadFilter {
  const col = (name: string) => `${alias || "wo_link"}.${name}`;
  const exists = (column: string, inner: string) => {
    const f = readFilter(actor, "work_order", inner);
    if (f.kind === "none" || f.kind === "via-parent") return null;
    const base = `EXISTS (SELECT 1 FROM work_order ${inner} WHERE ${inner}.id = ${col(column)}`;
    return f.kind === "all"
      ? { sql: `${base})`, params: [] as SqlValue[] }
      : { sql: `${base} AND (${f.sql}))`, params: f.params };
  };
  const from = exists("from_id", "lk_from");
  const to = exists("to_id", "lk_to");
  if (!from || !to) return { kind: "none" };
  return {
    kind: "where",
    sql: `${from.sql} AND ${to.sql}`,
    params: [...from.params, ...to.params],
  };
}

/** The OR of per-group filters: `all` wins, `none` drops out, `where` fragments are joined. */
function anyOf(parts: readonly ReadFilter[]): ReadFilter {
  const first = parts[0];
  if (parts.length === 1 && first) return first;
  if (parts.some((p) => p.kind === "all")) return { kind: "all" };
  const parent = parts.find((p) => p.kind === "via-parent");
  if (parent) return parent;
  const wheres = parts.filter((p) => p.kind === "where");
  const one = wheres[0];
  if (!one) return { kind: "none" };
  if (wheres.length === 1) return one;
  return {
    kind: "where",
    sql: wheres.map((w) => `(${w.sql})`).join(" OR "),
    params: wheres.flatMap((w) => w.params),
  };
}

/** `readFilter` of a single-role actor over `siteIds` (the matrix before contracts §68). */
function singleRoleFilter(
  personId: string,
  role: Role,
  siteIds: readonly string[],
  entity: EntityName,
  alias: string,
): ReadFilter {
  const spec = TABLES[entity];
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  const sites = [...siteIds];
  const siteList = sites.length ? sites.map(() => "?").join(", ") : "NULL";
  const admin = role === "admin";

  switch (entity) {
    case "org":
    case "category":
    case "failure_code":
    case "custom_field_def":
    case "custom_role":
      return { kind: "all" };
    case "hold_reason_def":
    case "downtime_reason_def":
      // Contracts §78.5, §86.1: the org-wide ones and the actor's sites', whatever the role.
      return {
        kind: "where",
        sql: `(${col("site_id")} IS NULL OR ${col("site_id")} IN (${siteList}))`,
        params: sites,
      };
    case "site":
      return admin
        ? { kind: "all" }
        : { kind: "where", sql: `${col("id")} IN (${siteList})`, params: sites };
    case "location":
    case "asset":
    case "floor_plan_pin":
    case "downtime_event":
    case "shift":
    case "tool":
    case "tool_checkout":
    // Contracts §170.3: every check of the group's sites, whatever the role.
    case "inspection":
      return { kind: "where", sql: `${col("site_id")} IN (${siteList})`, params: sites };
    case "shift_assignment":
      // Contracts §88.1: an operator's own roster lines.
      return role === "operator"
        ? {
            kind: "where",
            sql: `${col("site_id")} IN (${siteList}) AND ${col("person_id")} = ?`,
            params: [...sites, personId],
          }
        : { kind: "where", sql: `${col("site_id")} IN (${siteList})`, params: sites };
    case "work_order":
      // Contracts §40: `helper_ids` is a JSON array column; `json_each` reads it in SQLite.
      return role === "operator"
        ? {
            kind: "where",
            sql: `${col("site_id")} IN (${siteList}) AND (${col("assignee_id")} = ? OR EXISTS (SELECT 1 FROM json_each(${col("helper_ids")}) WHERE json_each.value = ?))`,
            params: [...sites, personId, personId],
          }
        : { kind: "where", sql: `${col("site_id")} IN (${siteList})`, params: sites };
    case "request":
      // Contracts §165.2: an operator also reads every remark of the site; managers and viewers
      // read every request and remark of the site but the floor-only remarks.
      if (role === "operator")
        return {
          kind: "where",
          sql: `${col("site_id")} IN (${siteList}) AND (${col("reporter_id")} = ? OR ${col("kind")} = 'remark')`,
          params: [...sites, personId],
        };
      if (!FLOOR_ONLY_READERS.has(role))
        return {
          kind: "where",
          sql: `${col("site_id")} IN (${siteList}) AND NOT (${col("kind")} = 'remark' AND ${col("floor_only")} = 1)`,
          params: sites,
        };
      return { kind: "where", sql: `${col("site_id")} IN (${siteList})`, params: sites };
    case "inventory_movement":
    case "budget":
    case "part_compatibility":
    case "part_site_limits":
    case "part_storeroom_limits":
    case "part_reservation":
    case "storeroom":
    case "purchase_order":
    case "purchase_order_line":
    case "stock_count":
    case "stock_count_line":
    case "pm_schedule":
    case "component_instance":
    case "meter":
      return role === "operator"
        ? { kind: "none" }
        : { kind: "where", sql: `${col("site_id")} IN (${siteList})`, params: sites };
    case "procedure": {
      // Contracts §53: the explicit org-wide case beside the site's own; §170.3: an operator's
      // group reads only the ones switched to **Operator check**.
      const scope = `(${col("site_id")} IS NULL OR ${col("site_id")} IN (${siteList}))`;
      return role === "operator"
        ? { kind: "where", sql: `${scope} AND ${col("operator_check")} = 1`, params: sites }
        : { kind: "where", sql: scope, params: sites };
    }
    case "part":
    // Contracts §76.2: the org-wide parts beside the site's own, like procedures.
    case "work_order_template":
    // Contracts §77.1: a procedure's filter.
    case "vendor":
    // Contracts §84.1: a procedure's filter.
    case "vendor_part":
    case "vendor_document":
    // Contracts §101.3: a vendor's filter.
    case "gl_code":
    // Contracts §122.7: a vendor's filter.
    case "asset_template":
      // Contracts §85.1: a work order template's filter.
      return role === "operator"
        ? { kind: "none" }
        : {
            kind: "where",
            sql: `(${col("site_id")} IS NULL OR ${col("site_id")} IN (${siteList}))`,
            params: sites,
          };
    case "team": {
      // Contracts §69.1: a procedure's filter; an operator's needs membership (`member_ids` is a
      // JSON array column, read with `json_each`).
      const scope = `(${col("site_id")} IS NULL OR ${col("site_id")} IN (${siteList}))`;
      return role === "operator"
        ? {
            kind: "where",
            sql: `${scope} AND EXISTS (SELECT 1 FROM json_each(${col("member_ids")}) WHERE json_each.value = ?)`,
            params: [...sites, personId],
          }
        : { kind: "where", sql: scope, params: sites };
    }
    case "skill":
      // Contracts §87.1: a category's reach within the actor's sites.
      return {
        kind: "where",
        sql: `(${col("site_id")} IS NULL OR ${col("site_id")} IN (${siteList}))`,
        params: sites,
      };
    case "person_certification":
      // Contracts §87.1: one's own; a manager's group adds the people of those sites.
      if (admin) return { kind: "all" };
      if (role !== "manager")
        return { kind: "where", sql: `${col("person_id")} = ?`, params: [personId] };
      return {
        kind: "where",
        sql: `(${col("person_id")} = ? OR ${col("person_id")} IN (SELECT person_id FROM membership WHERE site_id IN (${siteList}) AND deleted_at IS NULL))`,
        params: [personId, ...sites],
      };
    case "person": {
      if (admin) return { kind: "all" };
      // Contracts §99.2: the contractors of the group's sites, whatever the role there.
      const contractors = `(${col("kind")} = 'contractor' AND ${col("contractor_site_id")} IN (${siteList}))`;
      if (role === "operator")
        return {
          kind: "where",
          sql: `(${col("id")} = ? OR ${contractors})`,
          params: [personId, ...sites],
        };
      return {
        kind: "where",
        sql: `(${col("id")} = ? OR ${col("id")} IN (SELECT person_id FROM membership WHERE site_id IN (${siteList}) AND deleted_at IS NULL) OR ${contractors})`,
        params: [personId, ...sites, ...sites],
      };
    }
    case "membership":
      if (admin) return { kind: "all" };
      if (role === "operator")
        return { kind: "where", sql: `${col("person_id")} = ?`, params: [personId] };
      return {
        kind: "where",
        sql: `(${col("person_id")} = ? OR ${col("site_id")} IN (${siteList}))`,
        params: [personId, ...sites],
      };
    case "notification":
    case "saved_view":
      return { kind: "where", sql: `${col("person_id")} = ?`, params: [personId] };
    case "request_feedback":
      // Contracts §107.2: one's own answers in the group's sites; a manager's or an admin's group all
      // of its sites' answers.
      return atLeast(role, "manager")
        ? { kind: "where", sql: `${col("site_id")} IN (${siteList})`, params: sites }
        : {
            kind: "where",
            sql: `${col("by")} = ? AND ${col("site_id")} IN (${siteList})`,
            params: [personId, ...sites],
          };
    case "saved_report":
    case "dashboard":
      // Contracts §91.2: one's own; a manager's or an admin's group also the shared ones of its
      // sites and the shared org-wide ones.
      return atLeast(role, "manager")
        ? {
            kind: "where",
            sql: `(${col("person_id")} = ? OR (${col("shared")} = 1 AND (${col("site_id")} IS NULL OR ${col("site_id")} IN (${siteList}))))`,
            params: [personId, ...sites],
          }
        : { kind: "where", sql: `${col("person_id")} = ?`, params: [personId] };
    case "document":
      return {
        kind: "where",
        sql: `${col("site_id")} IN (${siteList}) AND ${col("access_class")} <> 'restricted'`,
        params: sites,
      };
    case "wo_status_transition":
    case "comment":
    case "attachment_link":
    case "checklist_result":
    case "document_revision":
    case "document_link":
    case "installation_record":
    case "meter_reading":
    case "labor_entry":
    case "additional_cost":
    case "work_timer":
    case "custom_field_value":
    case "work_order_asset":
    case "approval":
    case "po_approval":
    case "signature_proof":
    case "scan_confirmation":
    case "tool_checkin": {
      const parent = spec.parent;
      return parent ? { kind: "via-parent", parent } : { kind: "none" };
    }
    default:
      return { kind: "none" };
  }
}

// Write ---------------------------------------------------------------------------------------

function patchKeys(patch: Row | undefined): string[] {
  return patch ? Object.keys(patch) : [];
}

function onlyFields(patch: Row | undefined, allowed: readonly string[]): string[] {
  return patchKeys(patch).filter((k) => !allowed.includes(k));
}

/**
 * Whether `actor` may perform `action` on `entity`.
 *
 * Row semantics per action:
 * - `create` / `append`: `row` is the new row (the op payload).
 * - `update`: `row` is the current row, `patch` the fields being changed.
 * - `delete`: `row` is the current row.
 * - `retract`: `row` is the row being corrected, `patch` the correcting row.
 *
 * Dependent rows (comment, transition, attachment) need `ctx.parent` to check that the
 * actor can read the parent; without it the write is denied.
 *
 * Contracts §118.3: the base rule (`baseWrite`), and — only when it said yes — the switches a
 * custom role has turned off (`takeAway`). The one place the switches are read; the nested
 * `canWrite` calls inside `decide` stay this public function, so «the parent must allow it» includes
 * the parent's switches.
 */
export function canWrite(
  actor: Actor,
  entity: EntityName,
  action: WriteAction,
  row: Row,
  patch?: Row,
  ctx: ReadContext = {},
): Decision {
  const base = baseWrite(actor, entity, action, row, patch, ctx);
  return base.ok ? takeAway(actor, entity, action, row, patch, ctx) : base;
}

/** `canWrite` of the base role alone: the matrix before custom roles (contracts §118.3). */
function baseWrite(
  actor: Actor,
  entity: EntityName,
  action: WriteAction,
  row: Row,
  patch: Row | undefined,
  ctx: ReadContext,
): Decision {
  const spec = TABLES[entity];
  if (!spec.syncable) return deny(`${entity} is server-only and not writable through operations`);

  const editableAction = action === "create" || action === "update" || action === "delete";
  if (spec.kind === "editable" && !editableAction)
    return deny(`${entity} is editable: use create, update or delete`);
  if (spec.kind === "append-only" && editableAction)
    return deny(`${entity} is append-only: use append or retract`);

  // Contracts §118.3: a person whose last membership was removed keeps their last role and loses
  // every site (the registry's rule, so they can still sync and receive the `forget`s). With no
  // site there is nothing to check a row against, and no site whose switches apply — an org-wide
  // row, an admin table or a row without a site would pass on the role alone. They write nothing.
  // The contractor, survey and station actors, built on other paths, always carry the site they act
  // in; the system actor never reaches the matrix.
  if (actor.site_ids.length === 0)
    return deny(`a person without a site may not ${action} ${entity} (no membership left)`);

  // Contracts §99.3: a contractor's link writes its own work order and four kinds of rows on it.
  const confined = confinedWriteRefusal(actor, entity, action, row);
  if (confined) return confined;
  // Contracts §107.2: a survey link appends its own request's answer, nothing else.
  const survey = surveyWriteDecision(actor, entity, action, row);
  if (survey) return survey;

  // Site scoping: operational rows must belong to one of the actor's sites. An org-wide
  // procedure (contracts §53: `site_id` null), team (§69), work order template (§77), part (§76)
  // or vendor (§84) belongs to every site, and a patch may make one so.
  const orgWide = (siteId: unknown) => ORG_WIDE_CAPABLE.has(entity) && siteId == null;
  const scoped = !ADMIN_TABLES.has(entity) && spec.siteColumn !== null;
  if (scoped) {
    const site = siteOf(entity, row);
    if (!orgWide(row.site_id) && !inSites(actor, site))
      return deny(`${entity} row is outside the actor's sites`);
    if (patch && "site_id" in patch && !orgWide(patch.site_id) && !inSites(actor, patch.site_id))
      return deny("cannot move a row to a site outside the actor's sites");
  }

  // Contracts §68.2: the role that decides is the one at the row's site (a dependent row: its
  // parent's); a move to another site needs the right role at both sites.
  const role = roleOfScope(actor, decidingScope(actor, entity, row, ctx));
  const here = decide(actor, role, entity, action, row, patch, ctx);
  if (!here.ok || !scoped || !patch || !("site_id" in patch) || patch.site_id === row.site_id)
    return here;
  const there = orgWide(patch.site_id) ? actor.role : (roleAt(actor, patch.site_id) ?? actor.role);
  return there === role ? here : decide(actor, there, entity, action, row, patch, ctx);
}

/**
 * Site-scoped tables whose rows may be org-wide (`site_id` null, contracts §68.3): procedures (§53),
 * teams (§69), work order templates (§77), parts (§76), vendors (§84), asset templates (§85) and
 * skills (§87). An org-wide row belongs to every site and is decided by the highest role.
 */
const ORG_WIDE_CAPABLE: ReadonlySet<EntityName> = new Set([
  "procedure",
  "team",
  "work_order_template",
  "part",
  // Contracts §78.5: configurable hold reasons.
  "hold_reason_def",
  "vendor",
  // Contracts §101.3: an org-wide offer or an org-wide vendor's document.
  "vendor_part",
  "vendor_document",
  // Contracts §122.1: an org-wide GL code (a budget is always a site's).
  "gl_code",
  // Contracts §86.1: configurable downtime reasons.
  "downtime_reason_def",
  "asset_template",
  "skill",
  // Contracts §91.2: a saved report or a dashboard over all of one's sites.
  "saved_report",
  "dashboard",
]);

/** The scope of a write decided by the actor's highest role (contracts §118.3): no site applies. */
const HIGHEST: unique symbol = Symbol("highest");
/** What decides a write: a site id, or `HIGHEST`. */
type Scope = string | typeof HIGHEST;

/**
 * What decides a write on `row` (contracts §68.2, §118.3): `HIGHEST` for the admin tables and
 * org-wide rows (no site, or an org-wide procedure) and for a site outside the actor's own — the
 * highest role decides; the parent's scope for a dependent row whose parent resolves; otherwise the
 * row's own site. The role (`roleOfScope`) and the sites whose switches apply (`takeAway`) both
 * come from it, so they never drift. An unresolved parent is refused by the rule itself.
 */
function decidingScope(actor: Actor, entity: EntityName, row: Row, ctx: ReadContext): Scope {
  if (ADMIN_TABLES.has(entity)) return HIGHEST;
  const spec = TABLES[entity];
  if (spec.parent) {
    const parent = parentOf(entity, row, ctx);
    if (parent && parent !== "unresolved") {
      return decidingScope(actor, parent.entity, parent.row, ctx);
    }
  }
  if (!spec.siteColumn) return HIGHEST;
  if (ORG_WIDE_CAPABLE.has(entity) && row.site_id == null) return HIGHEST;
  const site = siteOf(entity, row);
  return site !== undefined && actor.site_ids.includes(site) ? site : HIGHEST;
}

/** The role a scope is decided by: the actor's highest, or their role at that site. */
function roleOfScope(actor: Actor, scope: Scope): Role {
  return scope === HIGHEST ? actor.role : (roleAt(actor, scope) ?? actor.role);
}

/** Rows a viewer may still write (contracts §68.1): their own, whatever the role. */
const VIEWER_OWN_ENTITIES: ReadonlySet<EntityName> = new Set([
  "notification",
  "saved_view",
  "person",
]);

/**
 * Contracts §165.3: who writes a remark (a `request` row of kind `remark`). Nobody writes one they
 * cannot read, so a manager makes, edits and deletes no floor-only remark and an admin does; a
 * create is always as oneself, by any role that may report, with no triage field; the reporter
 * fixes what and where while it is new; a technician of the site answers any remark (the status
 * with what a decision carries, under `REQUEST_TRANSITIONS`); a manager and up as on a request they
 * read; other operators read, comment and attach, never edit or answer.
 */
function remarkWriteDecision(
  actor: Actor,
  role: Role,
  action: WriteAction,
  row: Row,
  patch: Row | undefined,
  ctx: ReadContext,
): Decision {
  if (!canRead(actor, "request", row, ctx))
    return deny(`${role} may not ${action} a remark they cannot read`);
  if (action === "create") {
    if (row.reporter_id !== actor.person_id)
      return deny(`${role} may send a remark only as themselves`);
    const triage = REQUEST_TRIAGE_FIELDS.filter((k) => k !== "status" && row[k] != null);
    if (triage.length) return deny(`${role} may not set ${triage.join(", ")} on a remark`);
    return ok;
  }
  if (action === "delete")
    return atLeast(role, "manager") ? ok : deny(`${role} may not delete remarks`);
  if (atLeast(role, "manager")) return ok;
  const reporterEdit =
    row.reporter_id === actor.person_id &&
    (row.status ?? "new") === "new" &&
    onlyFields(patch, REPORTER_REMARK_FIELDS).length === 0;
  if (reporterEdit) return ok;
  if (role === "technician") {
    const extra = onlyFields(patch, REMARK_ANSWER_FIELDS);
    return extra.length ? deny(`a technician may not change ${extra.join(", ")} on a remark`) : ok;
  }
  if (row.reporter_id !== actor.person_id) return deny(`${role} may only edit remarks they sent`);
  if ((row.status ?? "new") !== "new")
    return deny("the reporter may edit a remark only while it is new");
  return deny(
    `the reporter may not change ${onlyFields(patch, REPORTER_REMARK_FIELDS).join(", ")} on a remark`,
  );
}

/**
 * Contracts §168.3: whether `patch` is a technician's **Take** of the plain `new` request `row`: only
 * `REQUEST_TAKE_FIELDS`, `status: accepted`, `triaged_by` the person, and a `work_order_id` whose work
 * order — as the context resolves it, the create comes first in the batch — is assigned to the person
 * and names this request as its source. A context that cannot resolve it is a refusal, not a pass.
 */
function isRequestTake(self: string, row: Row, patch: Row | undefined, ctx: ReadContext): boolean {
  if (!patch || (row.status ?? "new") !== "new") return false;
  if (onlyFields(patch, REQUEST_TAKE_FIELDS).length > 0) return false;
  if (patch.status !== "accepted" || patch.triaged_by !== self) return false;
  const workOrderId = str(patch.work_order_id);
  if (!workOrderId || !ctx.parent) return false;
  const workOrder = ctx.parent("work_order", workOrderId);
  return workOrder?.assignee_id === self && workOrder.source_request_id === row.id;
}

/** `canWrite` with the deciding role resolved (contracts §68.2). */
function decide(
  actor: Actor,
  role: Role,
  entity: EntityName,
  action: WriteAction,
  row: Row,
  patch: Row | undefined,
  ctx: ReadContext,
): Decision {
  const isAdmin = role === "admin";
  const self = actor.person_id;

  // Contracts §68.1: a viewer writes nothing except the rows that are theirs (checked below).
  if (role === "viewer" && !VIEWER_OWN_ENTITIES.has(entity))
    return deny(`viewer may not ${action} ${entity}`);

  switch (entity) {
    case "org":
      // Created once by the first-run seed (an admin through instance-signed ops), then updated.
      if (action === "delete") return deny("org cannot be deleted");
      return isAdmin ? ok : deny(`only admin may ${action} org`);

    case "site":
      if (isAdmin) return ok;
      // The manager of that site (§68.2: the role at the site itself).
      if (action === "update" && roleAt(actor, row.id) === "manager") return ok;
      return deny(`${role} may not ${action} site`);

    case "location":
    case "asset":
    // Contracts §102.6: a pin on a floor plan, by a manager at the site like the location.
    case "floor_plan_pin":
      // Contracts §153.2: a technician writes the machine's pinned note, and only that.
      if (
        entity === "asset" &&
        action === "update" &&
        atLeast(role, "technician") &&
        patchKeys(patch).includes("machine_note") &&
        onlyFields(patch, MACHINE_NOTE_FIELDS).length === 0
      )
        return ok;
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} ${entity}`);

    case "work_order": {
      if (action === "delete")
        return atLeast(role, "manager") ? ok : deny(`${role} may not delete work orders`);
      // Contracts §82: imported history — the id in the old CMMS, the reported time, the file —
      // is written by a manager at the work order's site (the work order import), never below.
      const imported = WO_IMPORT_FIELDS.filter((k) =>
        action === "create" ? row[k] != null : patch !== undefined && k in patch,
      );
      if (imported.length && !atLeast(role, "manager"))
        return deny(`${role} may not set ${imported.join(", ")} on a work order`);
      // Contracts §89.2: the label scan a work order asks for is the planner's.
      if (!atLeast(role, "manager") && setsRequireScan(action, row, patch))
        return deny(`${role} may not change require_scan on a work order`);
      if (role !== "operator") {
        // Contracts §166.4: a quick fix is one's own work — assigned to the person who records it.
        if (action === "create" && row.quick_fix === true && row.assignee_id !== self)
          return deny("a quick fix is assigned to the person who made it");
        return ok;
      }
      if (action === "create") return deny("operator may not create work orders (use a request)");
      // Contracts §40: a helper moves the work order like the assignee.
      if (!actorWorksOn(actor, row))
        return deny("operator may only update work orders assigned to them or they help on");
      const extra = onlyFields(patch, OPERATOR_WO_FIELDS);
      if (extra.length) return deny(`operator may not change ${extra.join(", ")} on a work order`);
      return ok;
    }

    case "request": {
      // Contracts §165.1: `kind` and `floor_only` are set at the create and never again.
      if (action === "update" && patchKeys(patch).some((k) => k === "kind" || k === "floor_only"))
        return deny("kind and floor_only are set once, at the create");
      if (isRemark(row)) return remarkWriteDecision(actor, role, action, row, patch, ctx);
      // Contracts §22: everyone reports in their sites (an operator only as themselves); triage
      // is the manager's; the reporter may still fix what and where while the request is new.
      if (action === "delete")
        return atLeast(role, "manager") ? ok : deny(`${role} may not delete requests`);
      if (atLeast(role, "manager")) return ok;
      if (action === "create") {
        if (role === "operator" && row.reporter_id !== self)
          return deny("operator may report a request only as themselves");
        const triage = REQUEST_TRIAGE_FIELDS.filter((k) => k !== "status" && row[k] != null);
        if (triage.length) return deny(`${role} may not set ${triage.join(", ")} on a request`);
        return ok;
      }
      // Contracts §168.3: a technician Takes a new request — accepts it into a work order of their own.
      if (action === "update" && role === "technician" && isRequestTake(self, row, patch, ctx))
        return ok;
      if (row.reporter_id !== self) return deny(`${role} may only edit requests they reported`);
      if ((row.status ?? "new") !== "new")
        return deny("the reporter may edit a request only while it is new");
      const extra = onlyFields(patch, REPORTER_REQUEST_FIELDS);
      if (extra.length) return deny(`the reporter may not change ${extra.join(", ")} on a request`);
      return ok;
    }

    case "person": {
      // Contracts §99.2: contractors are the server's (its instance-signed ops pass past this
      // matrix); no node makes one, edits one or names the contractor fields.
      const contractorFields = CONTRACTOR_PERSON_FIELDS.filter((k) =>
        action === "create" ? row[k] != null : patch !== undefined && k in patch,
      );
      if (row.kind === "contractor" || contractorFields.length)
        return deny("contractors are written by the server only");
      if (isAdmin) return ok;
      // Contracts §81.1: a manager sets the hours per week of a person of a site where they are
      // a manager (their own too) — that field alone.
      if (
        action === "update" &&
        onlyFields(patch, MANAGER_PERSON_FIELDS).length === 0 &&
        (ctx.personSites?.(str(row.id) ?? "") ?? []).some((s) => roleAt(actor, s) === "manager")
      )
        return ok;
      if (action === "update" && row.id === self) {
        const extra = onlyFields(patch, SELF_PERSON_FIELDS);
        return extra.length ? deny(`a person may not change own ${extra.join(", ")}`) : ok;
      }
      return deny(`${role} may not ${action} person`);
    }

    case "membership":
      return isAdmin ? ok : deny(`only admin may ${action} membership`);

    case "notification": {
      // Contracts §25: the server creates them (instance-signed ops bypass this matrix); the
      // recipient marks their own as read; nobody deletes one.
      if (action === "create") return deny("notifications are created by the server only");
      if (action === "delete") return deny("notifications cannot be deleted");
      if (row.person_id !== self) return deny("only the recipient may update a notification");
      const extra = onlyFields(patch, RECIPIENT_NOTIFICATION_FIELDS);
      if (extra.length) return deny(`the recipient may not change ${extra.join(", ")}`);
      return ok;
    }
    case "saved_view": {
      // Contracts §56: one's own views only, every role; the owner never changes (a create names
      // the actor, an update may not move the view to someone else).
      if (row.person_id !== self) return deny("only the owner may write a saved view");
      if (patch && "person_id" in patch && patch.person_id !== self)
        return deny("a saved view cannot change owner");
      return ok;
    }
    case "saved_report":
    case "dashboard": {
      // Contracts §91.2: the owner's alone, while a manager or an admin where it applies (the role
      // at its site; the highest for an org-wide one); a row never changes owner.
      const what = entity === "dashboard" ? "dashboards" : "saved reports";
      if (row.person_id !== self) return deny(`only the owner may write ${what}`);
      if (patch && "person_id" in patch && patch.person_id !== self)
        return deny(`${what} cannot change owner`);
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} ${what}`);
    }
    case "pm_schedule":
      // Contracts §24: managers plan preventive maintenance; the server's generator writes its
      // bookkeeping (`next_due_at`, `last_work_order_id`) through instance-signed ops.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} PM schedules`);

    case "category": {
      // Contracts §28: org-wide reference data, the manager's (no site to scope it by). Contracts
      // §122.2, §122.7 (review M4): the map from a category to an account, its `gl_code_id`, is
      // administrators' only — it is resolved when a report is read, so a manager at one site who
      // re-maps «Bearings» would silently change every site's spend history. A create naming a code,
      // an update naming the column at all (clearing it too) is the map.
      if (!atLeast(role, "manager")) return deny(`${role} may not ${action} categories`);
      const maps =
        action === "create"
          ? row.gl_code_id != null
          : action === "update" && patch !== undefined && "gl_code_id" in patch;
      return maps && !atLeast(role, "admin")
        ? deny(`${role} may not map categories to GL codes: administrators do`)
        : ok;
    }

    case "procedure":
      // Contracts §53: the manager's reference data — a site's one in that site (scoped above), an
      // org-wide one by any manager, like a category.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} procedures`);
    case "team":
      // Contracts §69.1: like a procedure — a site's team by a manager at that site (scoped and
      // decided by the role there), an org-wide one by any manager.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} teams`);
    case "work_order_template":
      // Contracts §77.1: like a procedure — a site's template by a manager at that site, an
      // org-wide one by any manager.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} work order templates`);
    case "hold_reason_def":
      // Contracts §78.5: like a team — a site's hold reason by a manager at that site, an
      // org-wide one by any manager.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} hold reasons`);
    case "downtime_reason_def":
      // Contracts §86.1: like a hold reason — a site's by a manager at that site, an org-wide one
      // by any manager.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} downtime reasons`);
    case "approval": {
      // Contracts §78.2: asking is for whoever may move the work order's status (an operator on a
      // work order assigned to them or they help on, technicians and up at its site); deciding is
      // a manager's or an admin's at the work order's site (the role there decides, §68.2). A
      // wrong row is retracted like any fact: by its author or a manager.
      const parent = parentOf(entity, row, ctx);
      if (parent === "unresolved")
        return deny(`${entity} needs ctx.parent to check the parent row`);
      if (!parent) return deny(`${entity} parent row not found`);
      if (!canRead(actor, parent.entity, parent.row, ctx))
        return deny(`${role} cannot read the work order this approval belongs to`);
      if (action === "retract") return retractDecision(actor, role, entity, row);
      if (action !== "append") return deny(`${entity} is append-only: use append or retract`);
      if (row.decision === "requested") {
        const onParent = canWrite(
          actor,
          "work_order",
          "update",
          parent.row,
          { status: "on_hold", hold_reason: "waiting_approval" },
          ctx,
        );
        return onParent.ok ? ok : deny(APPROVAL_NOT_ALLOWED);
      }
      return atLeast(role, "manager") ? ok : deny(APPROVAL_NOT_ALLOWED);
    }
    case "vendor":
      // Contracts §84.1: like a procedure — a site's vendor by a manager at that site, an
      // org-wide one by any manager.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} vendors`);
    case "vendor_part":
    case "vendor_document":
      // Contracts §101.3: like a vendor — a manager at the row's site, an org-wide row any manager.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} ${entity}`);
    case "gl_code":
      // Contracts §122.1, §122.7: a site's code by a manager at that site, but an ORG-WIDE one only
      // by an administrator (review M4: the code of a category is resolved when a report is read, so
      // one manager's re-mapping or renaming of an org-wide code would change every site's history);
      // never deleted: a code is deactivated, and every row that names it stays valid. A move between
      // scopes touches the organization's when either end is it, so it needs an administrator too.
      if (action === "delete") return deny("GL codes are deactivated, never deleted");
      if (
        row.site_id == null ||
        (patch !== undefined && "site_id" in patch && patch.site_id == null)
      ) {
        return atLeast(role, "admin")
          ? ok
          : deny(
              `${role} may not ${action} organization-wide GL codes: administrators map the organization's accounts`,
            );
      }
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} GL codes`);
    case "budget":
      // Contracts §122.4, §122.7: a site's budget, by a manager at that site (a move needs one at
      // both sites; the keys never change anyway, `budget_key_fixed`).
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} budgets`);
    case "asset_template":
      // Contracts §85.1: like a work order template — a site's by a manager at that site, an
      // org-wide one by any manager.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} asset templates`);
    case "skill":
      // Contracts §87.1: like a team — a site's skill by a manager at that site, an org-wide one by
      // any manager.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} skills`);
    case "person_certification": {
      // Contracts §87.1: the managers and admins of a site the person belongs to (an admin
      // anywhere); the person alone may not, and a certification never changes owner.
      if (patch && "person_id" in patch && patch.person_id !== row.person_id)
        return deny("a certification cannot change owner");
      if (isAdmin || managesPerson(actor, row.person_id, ctx)) return ok;
      return deny(`${role} may not ${action} certifications of this person`);
    }
    case "shift":
    case "shift_assignment":
      // Contracts §88.1: a site's shifts and roster are its managers' (the role at the site).
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} ${entity}`);
    case "failure_code":
      // Contracts §55: org-wide reference data like categories, the manager's.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} failure codes`);

    case "downtime_event": {
      // Contracts §147.2: `source` is the bridge's alone. The server's own ops bypass this matrix, so
      // a create or an update that names the column at all is a client's, whatever its role or value.
      if (action === "create" ? "source" in row : patchKeys(patch).includes("source"))
        return deny(DOWNTIME_SOURCE_REFUSED);
      // Contracts §29: a stop is recorded by whoever sees it (an operator only as themselves);
      // technicians and up edit any; deleting a record of the plant's downtime is the manager's.
      // Contracts §173: an operator ends any stop of their site and says what happened, whoever
      // recorded it (a mechanic who forgot, `/report`, a device) — and changes nothing else.
      if (action === "delete")
        return atLeast(role, "manager") ? ok : deny(`${role} may not delete downtime events`);
      if (role !== "operator") return ok;
      if (action === "create") {
        return row.reported_by === self
          ? ok
          : deny("operator may record downtime only as themselves");
      }
      const extra = onlyFields(patch, OPERATOR_DOWNTIME_FIELDS);
      if (extra.length) return deny(`operator may not change ${extra.join(", ")} on downtime`);
      return ok;
    }

    case "document":
      // Contracts §27: technicians and up add and edit the documents of their sites; deleting
      // one is the manager's.
      if (action === "delete")
        return atLeast(role, "manager") ? ok : deny(`${role} may not delete documents`);
      return atLeast(role, "technician") ? ok : deny(`${role} may not ${action} documents`);

    case "component_instance":
      // Contracts §37: technicians and up add, install, replace and remove the components of
      // their sites; deleting a component's record is the manager's.
      if (action === "delete")
        return atLeast(role, "manager") ? ok : deny(`${role} may not delete components`);
      return atLeast(role, "technician") ? ok : deny(`${role} may not ${action} components`);

    case "installation_record": {
      // Contracts §37: technicians and up record an installation or a removal on a component they
      // can read; only a manager or an admin retracts a record.
      if (!atLeast(role, "technician")) return deny(`${role} may not ${action} ${entity}`);
      const parent = parentOf(entity, row, ctx);
      if (parent === "unresolved")
        return deny(`${entity} needs ctx.parent to check the parent row`);
      if (!parent) return deny(`${entity} parent row not found`);
      if (!canRead(actor, parent.entity, parent.row, ctx))
        return deny(`${role} cannot read the ${parent.entity} this ${entity} belongs to`);
      if (action === "append") return ok;
      return atLeast(role, "manager") ? ok : deny(`${role} may not retract ${entity}`);
    }

    case "document_link":
    case "document_revision": {
      // Contracts §27: technicians and up link, pin and upload on a document they can read; a
      // revision is retracted by its author or a manager.
      if (!atLeast(role, "technician")) return deny(`${role} may not ${action} ${entity}`);
      const parent = parentOf(entity, row, ctx);
      if (parent === "unresolved")
        return deny(`${entity} needs ctx.parent to check the parent row`);
      if (!parent) return deny(`${entity} parent row not found`);
      if (!canRead(actor, parent.entity, parent.row, ctx))
        return deny(`${role} cannot read the ${parent.entity} this ${entity} belongs to`);
      if (patch && typeof patch.document_id === "string" && entity === "document_link") {
        const target = parentOf(entity, { document_id: patch.document_id }, ctx);
        if (!target || target === "unresolved" || !canRead(actor, target.entity, target.row, ctx))
          return deny(`${role} cannot read the document this link would point at`);
      }
      if (entity === "document_link" || action === "append") return ok;
      return retractDecision(actor, role, entity, row);
    }

    case "meter":
      // Contracts §38: managers and up keep the meters of their sites.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} meters`);

    case "custom_field_def":
      // Contracts §41: org-wide reference data, the administrator's.
      return isAdmin ? ok : deny(`only admin may ${action} custom field definitions`);

    case "custom_role":
      // Contracts §118.1: an admin catalog like the custom field definitions, read by everyone.
      return isAdmin ? ok : deny(`only admin may ${action} custom roles`);

    case "custom_field_value": {
      // Contracts §41: a value is written by whoever may update the record it sits on (an operator
      // only on a work order assigned to them); moving a value to another record needs that
      // record too.
      const parent = parentOf(entity, row, ctx);
      if (parent === "unresolved")
        return deny(`${entity} needs ctx.parent to check the parent row`);
      if (!parent) return deny(`${entity} parent row not found`);
      const onParent = canWrite(actor, parent.entity, "update", parent.row, {}, ctx);
      if (!onParent.ok)
        return deny(
          `${role} may not ${action} custom values on this ${parent.entity}: ${onParent.reason}`,
        );
      if (patch && (typeof patch.entity_id === "string" || typeof patch.entity === "string")) {
        const moved = {
          entity: typeof patch.entity === "string" ? patch.entity : row.entity,
          entity_id: typeof patch.entity_id === "string" ? patch.entity_id : row.entity_id,
        };
        const target = parentOf(entity, moved, ctx);
        if (!target || target === "unresolved") return deny(`${entity} target row not found`);
        const onTarget = canWrite(actor, target.entity, "update", target.row, {}, ctx);
        if (!onTarget.ok)
          return deny(`${role} may not move a custom value to this ${target.entity}`);
      }
      return ok;
    }

    case "meter_reading": {
      // Contracts §38: technicians and up read a meter they can see; a correction (retract) is
      // the manager's, whoever took the reading.
      if (!atLeast(role, "technician")) return deny(`${role} may not ${action} meter readings`);
      const parent = parentOf(entity, row, ctx);
      if (parent === "unresolved")
        return deny(`${entity} needs ctx.parent to check the parent row`);
      if (!parent) return deny(`${entity} parent row not found`);
      if (!canRead(actor, parent.entity, parent.row, ctx))
        return deny(`${role} cannot read the meter this reading belongs to`);
      if (action === "append") return ok;
      return atLeast(role, "manager") ? ok : deny(`${role} may not retract meter readings`);
    }
    case "part":
    case "part_compatibility":
    // Contracts §94.1: an org-wide part's limits at a site — a manager at that site.
    case "part_site_limits":
    // Contracts §100.5: a part's limits in a storeroom — a manager at the row's site.
    case "part_storeroom_limits":
      // Contracts §35: the catalog and what fits where are the manager's reference data; an
      // org-wide part (§76.2) any manager's (decided by the highest role, like a procedure).
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} ${entity}`);

    case "purchase_order":
      return purchaseOrderDecision(role, action, row, patch);
    case "purchase_order_line":
      // Contracts §103.5: the lines of a site's purchase orders — technicians and up at the row's
      // site (the authority keeps them still once the PO is past its draft, `po_not_draft`).
      return atLeast(role, "technician")
        ? ok
        : deny(`${role} may not ${action} purchase order lines`);
    case "po_approval": {
      // Contracts §103.4: asking is for whoever may submit the PO; deciding is a manager's or an
      // admin's at the PO's site (the role there decides, §68.2). Retracted like any fact.
      const parent = parentOf(entity, row, ctx);
      if (parent === "unresolved")
        return deny(`${entity} needs ctx.parent to check the parent row`);
      if (!parent) return deny(`${entity} parent row not found`);
      if (!canRead(actor, parent.entity, parent.row, ctx))
        return deny(`${role} cannot read the purchase order this approval belongs to`);
      if (action === "retract") return retractDecision(actor, role, entity, row);
      if (action !== "append") return deny(`${entity} is append-only: use append or retract`);
      if (row.decision === "requested") {
        const onParent = canWrite(
          actor,
          "purchase_order",
          "update",
          parent.row,
          { status: "submitted" },
          ctx,
        );
        return onParent.ok ? ok : deny(PO_APPROVAL_NOT_ALLOWED);
      }
      return atLeast(role, "manager") ? ok : deny(PO_APPROVAL_NOT_ALLOWED);
    }

    case "storeroom":
      // Contracts §100.2: the server makes a site's first storeroom (instance-signed ops bypass
      // this matrix); a manager at the site adds, edits and removes the others. The invariants keep
      // the default (the greatest id) and a storeroom with stock (`storeroom_default`,
      // `storeroom_not_empty`, `storeroom_above_default`).
      if (atLeast(role, "manager")) return ok;
      return deny(
        action === "update"
          ? `${role} may not update the storeroom`
          : `${role} may not ${action} storerooms`,
      );

    case "part_reservation":
      // Contracts §105.7: whoever issues reserves — a technician and up at the row's site.
      return atLeast(role, "technician") ? ok : deny(`${role} may not ${action} ${entity}`);
    case "stock_count":
      // Contracts §104.3: a site's counts are its managers'; a session is cancelled, never deleted
      // (its lines and its movements keep naming it).
      if (action === "delete") return deny("count sessions are cancelled, never deleted");
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} stock counts`);

    case "inspection":
      // Contracts §170.3: operators and up append a check as themselves (a viewer writes nothing,
      // §68.1); a check is never updated, and a wrong one is retracted by managers and up only.
      if (action === "retract")
        return atLeast(role, "manager") ? ok : deny(`${role} may not retract checks`);
      if (action !== "append") return deny(`${entity} is append-only: use append or retract`);
      return row.by === self ? ok : deny(`${entity} is appended by its author only`);

    case "stock_count_line":
      // Contracts §104.3: technicians and up count; a wrong line is retracted by managers and up.
      if (action === "retract")
        return atLeast(role, "manager") ? ok : deny(`${role} may not retract count lines`);
      return atLeast(role, "technician") ? ok : deny(`${role} may not count stock`);

    case "inventory_movement": {
      if (role === "operator") return deny("operator may not record inventory movements");
      if (action === "append") {
        const reason = row.reason as MovementReason;
        if (role === "technician" && !TECHNICIAN_MOVEMENT_REASONS.has(reason))
          return deny(
            `technician may append only ${[...TECHNICIAN_MOVEMENT_REASONS].join("/")} movements, not ${reason}`,
          );
        if (!MOVEMENT_REASONS.includes(reason))
          return deny(`unknown movement reason ${String(reason)}`);
        return ok;
      }
      return retractDecision(actor, role, entity, row);
    }

    case "labor_entry":
    case "additional_cost": {
      // Contracts §40: whoever may update the work order logs time or a cost on it; below manager
      // the time is the assignee's, a helper's or one's own (an operator: only their own); a
      // wrong entry is retracted by managers and up.
      const parent = parentOf(entity, row, ctx);
      if (parent === "unresolved")
        return deny(`${entity} needs ctx.parent to check the parent row`);
      if (!parent) return deny(`${entity} parent row not found`);
      if (action === "retract") {
        if (!atLeast(role, "manager")) return deny(`${role} may not retract ${entity}`);
        return canRead(actor, parent.entity, parent.row, ctx)
          ? ok
          : deny(`${role} cannot read the work order this ${entity} belongs to`);
      }
      const onParent = canWrite(actor, "work_order", "update", parent.row, {}, ctx);
      if (!onParent.ok)
        return deny(`${role} may not add ${entity} to this work order: ${onParent.reason}`);
      if (entity === "labor_entry" && !atLeast(role, "manager")) {
        const person = str(row.person_id) ?? "";
        const allowed = person === self || (role !== "operator" && worksOn(parent.row, person));
        if (!allowed)
          return deny(`${role} may log time only for themselves, the assignee or a helper`);
      }
      return ok;
    }

    case "work_timer": {
      // Contracts §64: one's own timer runs on a work order one may log one's own time on (the
      // labour entry's rule: whoever may update the work order); stopping it needs only to read
      // the work order; managers and up stop anyone's. Never moved, never deleted.
      const parent = parentOf(entity, row, ctx);
      if (parent === "unresolved")
        return deny(`${entity} needs ctx.parent to check the parent row`);
      if (!parent) return deny(`${entity} parent row not found`);
      if (action === "delete") return deny("a timer is stopped, never deleted");
      if (
        action === "update" &&
        patch &&
        (("person_id" in patch && patch.person_id !== row.person_id) ||
          ("work_order_id" in patch && patch.work_order_id !== row.work_order_id))
      )
        return deny("a timer stays with its work order and person");
      const stop =
        action === "update" &&
        patch?.started_at === null &&
        onlyFields(patch, ["started_at", "updated_at"]).length === 0;
      if (row.person_id !== self) {
        if (!stop || !atLeast(role, "manager"))
          return deny(`${role} may only start or stop their own timer`);
        return canRead(actor, parent.entity, parent.row, ctx)
          ? ok
          : deny(`${role} cannot read the work order this timer belongs to`);
      }
      if (stop)
        return canRead(actor, parent.entity, parent.row, ctx)
          ? ok
          : deny(`${role} cannot read the work order this timer belongs to`);
      const onParent = canWrite(actor, "work_order", "update", parent.row, {}, ctx);
      if (!onParent.ok)
        return deny(`${role} may not run a timer on this work order: ${onParent.reason}`);
      return ok;
    }

    case "wo_status_transition":
    case "comment":
    case "attachment_link": {
      const parent = parentOf(entity, row, ctx);
      if (parent === "unresolved")
        return deny(`${entity} needs ctx.parent to check the parent row`);
      if (!parent) return deny(`${entity} parent row not found`);
      if (!canRead(actor, parent.entity, parent.row, ctx))
        return deny(`${role} cannot read the ${parent.entity} this ${entity} belongs to`);
      // Contracts §171.4: «Washdown done» (kind `washdown`) is the operator's record on a machine —
      // appended by whoever may comment there (every role but the viewer, refused above), as
      // themselves, never on a remark, request or work order. It notifies nobody.
      if (entity === "comment" && action === "append" && row.kind === "washdown") {
        if (parent.entity !== "asset") return deny("a washdown sits only on a machine");
        if (row.by !== self) return deny(`${role} may record a washdown only as themselves`);
        return ok;
      }
      // Contracts §166.2: a comment with a `kind` («Seen») is the answer of whoever may change the
      // remark's status — never its writer — and sits on a remark only.
      if (entity === "comment" && action === "append" && row.kind != null) {
        if (parent.entity !== "request" || !isRemark(parent.row))
          return deny("a comment with a kind sits only on a remark");
        if (row.by !== self) return deny(`${role} may mark a remark only as themselves`);
        if (parent.row.reporter_id === self)
          return deny("the writer of a remark does not answer it");
        // The status stands for «an answer» here; the matrix does not look at its value.
        const onParent = canWrite(
          actor,
          "request",
          "update",
          parent.row,
          { status: "accepted" },
          ctx,
        );
        return onParent.ok ? ok : deny(`${role} may not answer this remark: ${onParent.reason}`);
      }
      // Contracts §87.1: a certificate's scan is written by whoever may edit the certification
      // (its managers and admins), not by everyone who reads it (the person themselves).
      if (parent.entity === "person_certification") {
        const onParent = canWrite(actor, parent.entity, "update", parent.row, {}, ctx);
        if (!onParent.ok)
          return deny(`${role} may not ${action} scans of this certification: ${onParent.reason}`);
        return ok;
      }
      // Contracts §103.5: a purchase order's file (the invoice, a quote) by whoever may update it.
      if (parent.entity === "purchase_order") {
        const onParent = canWrite(actor, parent.entity, "update", parent.row, {}, ctx);
        if (!onParent.ok)
          return deny(`${role} may not ${action} files of this purchase order: ${onParent.reason}`);
        return ok;
      }
      // Contracts §101.6: a vendor document's file likewise — its managers, not every reader.
      if (parent.entity === "vendor_document") {
        const onParent = canWrite(actor, parent.entity, "update", parent.row, {}, ctx);
        if (!onParent.ok)
          return deny(
            `${role} may not ${action} files of this vendor document: ${onParent.reason}`,
          );
        return ok;
      }
      if (action === "append") return ok;
      return retractDecision(actor, role, entity, row);
    }

    case "work_order_asset": {
      // Contracts §62: as a checklist answer — whoever may update the work order writes its list
      // of assets; an operator (on a work order assigned to them or they help on) only skips and
      // unskips an asset, never adds, removes or reorders one (the work order's `asset_id` is not
      // theirs either).
      const parent = parentOf(entity, row, ctx);
      if (parent === "unresolved")
        return deny(`${entity} needs ctx.parent to check the parent row`);
      if (!parent) return deny(`${entity} parent row not found`);
      const onParent = canWrite(actor, "work_order", "update", parent.row, {}, ctx);
      if (!onParent.ok)
        return deny(`${role} may not change the assets of this work order: ${onParent.reason}`);
      if (role !== "operator") return ok;
      if (action !== "update") return deny(`operator may not ${action} the assets of a work order`);
      const extra = onlyFields(patch, OPERATOR_ROUND_FIELDS);
      if (extra.length) return deny(`operator may not change ${extra.join(", ")} on a round`);
      return ok;
    }

    case "wo_link": {
      // Contracts §97.1: a technician and up at the `from` work order's site (the deciding role)
      // links it to a work order they read; Unlink is a retract by the author or a manager there.
      // Both work orders must be resolved and read — never guessed.
      if (!ctx.parent) return deny(`${entity} needs ctx.parent to check the work orders`);
      const ends = linkEnds(row, ctx);
      if (!ends) return deny(`${entity} work order not found`);
      if (
        !canRead(actor, "work_order", ends.from, ctx) ||
        !canRead(actor, "work_order", ends.to, ctx)
      )
        return deny(`${role} cannot read the two work orders of this link`);
      if (!atLeast(role, "technician")) return deny(`${role} may not link work orders`);
      if (action === "retract") return retractDecision(actor, role, entity, row);
      return action === "append" ? ok : deny(`${entity} is append-only: use append or retract`);
    }

    case "signature_proof":
      // Contracts §108.6: written by the server only, when it checked the signer's password
      // (instance-signed ops bypass this matrix); nobody writes or retracts one through sync.
      return deny("signature proofs are written by the server only");
    case "request_feedback": {
      // Contracts §107.2: the request's reporter answers as themselves, in the app; nobody
      // retracts an answer and nobody answers for someone else.
      if (action !== "append") return deny(`nobody may ${action} ${entity}`);
      if (row.by !== self) return deny(`${entity} is appended by its author only`);
      if (row.via !== "app") return deny(`${role} answers in the app`);
      const requestId = str(row.request_id);
      if (!ctx.parent) return deny(`${entity} needs ctx.parent to check the request`);
      const request = requestId ? ctx.parent("request", requestId) : undefined;
      if (!request) return deny(`${entity} request not found`);
      // Contracts §165.8: managers read every answer of their site (§107.2) and a «No» becomes a
      // plain request with the original's title (§107.5), so a floor-only remark is never asked.
      if (isFloorOnlyRemark(request))
        return deny("«Did it help?» is not asked of a floor-only remark");
      return request.reporter_id === self
        ? ok
        : deny("only the request's reporter answers «Did it help?»");
    }

    case "scan_confirmation": {
      // Contracts §89.1: whoever may update the work order confirms they stood at its machine; a
      // confirmation by hand (no scan, a reason) is a manager's; a wrong one is retracted by
      // managers and up.
      const parent = parentOf(entity, row, ctx);
      if (parent === "unresolved")
        return deny(`${entity} needs ctx.parent to check the parent row`);
      if (!parent) return deny(`${entity} parent row not found`);
      if (action === "retract") {
        if (!atLeast(role, "manager")) return deny(`${role} may not retract ${entity}`);
        return canRead(actor, parent.entity, parent.row, ctx)
          ? ok
          : deny(`${role} cannot read the work order this ${entity} belongs to`);
      }
      const onParent = canWrite(actor, "work_order", "update", parent.row, {}, ctx);
      if (!onParent.ok)
        return deny(`${role} may not confirm a scan on this work order: ${onParent.reason}`);
      if (row.manual === true && !atLeast(role, "manager"))
        return deny(`${role} may not confirm without a scan`);
      return ok;
    }

    case "tool":
      // Contracts §106.3: a site's tools are its managers'.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} tools`);

    case "tool_checkout":
      // Contracts §106.3: technicians and up lend a tool to anyone, an operator takes one for
      // themselves; a wrong checkout is retracted by managers and up.
      if (action === "retract")
        return atLeast(role, "manager") ? ok : deny(`${role} may not retract tool checkouts`);
      if (atLeast(role, "technician")) return ok;
      if (role === "operator" && row.person_id === self) return ok;
      return deny(`${role} may check out a tool only to themselves`);

    case "tool_checkin": {
      // Contracts §106.3: technicians and up check in any checkout they read, an operator only the
      // one they hold; a wrong check-in is retracted by managers and up.
      const parent = parentOf(entity, row, ctx);
      if (parent === "unresolved")
        return deny(`${entity} needs ctx.parent to check the parent row`);
      if (!parent) return deny(`${entity} parent row not found`);
      if (!canRead(actor, parent.entity, parent.row, ctx))
        return deny(`${role} cannot read the checkout this check-in closes`);
      if (action === "retract")
        return atLeast(role, "manager") ? ok : deny(`${role} may not retract tool check-ins`);
      if (atLeast(role, "technician")) return ok;
      if (role === "operator" && parent.row.person_id === self) return ok;
      return deny(`${role} may check in only a tool they hold`);
    }

    case "checklist_result": {
      // Contracts §24: whoever may update the work order answers its checklist (an operator only
      // on a work order assigned to them, like the status); corrections as for other facts.
      const parent = parentOf(entity, row, ctx);
      if (parent === "unresolved")
        return deny(`${entity} needs ctx.parent to check the parent row`);
      if (!parent) return deny(`${entity} parent row not found`);
      const onParent = canWrite(actor, "work_order", "update", parent.row, {}, ctx);
      if (!onParent.ok)
        return deny(`${role} may not answer the checklist of this work order: ${onParent.reason}`);
      if (action === "append") return ok;
      return retractDecision(actor, role, entity, row);
    }

    default:
      return deny(`no rule for ${entity}`);
  }
}

/**
 * The matrix's refusal of an approval by someone who may not ask or decide (contracts §78.2): a
 * bare code, so Needs attention and the tests read it like an invariant's.
 */
export const APPROVAL_NOT_ALLOWED = "approval_not_allowed";

/**
 * The matrix's refusal of a client write that names `downtime_event.source` (contracts §147.2): a
 * bare code like the approval's; the bridge's ops are the server's own and never reach the matrix.
 */
export const DOWNTIME_SOURCE_REFUSED = "downtime_source_bridge_only";

/** Contracts §103.4: the matrix's refusal of a PO approval by someone who may not ask or decide. */
export const PO_APPROVAL_NOT_ALLOWED = "po_approval_not_allowed";

/**
 * A purchase order (contracts §103.5), by the role at its site: viewers and operators nothing; a
 * technician a draft's create and, while the PO is `draft` or `submitted`, its own fields and the
 * moves among draft / submitted / approved / cancelled; a manager or an admin everything. `auto:
 * true` is the server's (instance ops pass this matrix), never a person's.
 */
function purchaseOrderDecision(
  role: Role,
  action: WriteAction,
  row: Row,
  patch: Row | undefined,
): Decision {
  if (!atLeast(role, "technician")) return deny(`${role} may not ${action} purchase orders`);
  const setsAuto =
    action === "create" ? row.auto === true : patch !== undefined && patch.auto === true;
  if (setsAuto) return deny("only the server drafts a purchase order by itself");
  if (atLeast(role, "manager")) return ok;
  if (action === "create") {
    const extra = onlyFields(row, [
      ...PO_TECHNICIAN_FIELDS,
      "id",
      "site_id",
      "created_at",
      "auto",
      "_extra",
    ]).filter((k) => row[k] != null && !(k === "auto" && row[k] === false));
    if (extra.length > 0) return deny(`technician may not write ${extra.join(", ")}`);
    return ok;
  }
  // A create without `status` is a draft (the column's default; the row in state may lack it).
  if (!PO_TECHNICIAN_FROM.has((row.status ?? "draft") as PoStatus))
    return deny("technician may not change a purchase order once it is approved");
  if (action === "delete") return ok;
  const extra = onlyFields(patch, [...PO_TECHNICIAN_FIELDS, "auto", "_extra"]).filter(
    (k) => !(k === "auto" && patch?.[k] === false),
  );
  if (extra.length > 0) return deny(`technician may not write ${extra.join(", ")}`);
  if (patch && "status" in patch && !PO_TECHNICIAN_TO.has(patch.status as PoStatus))
    return deny(`technician may not move a purchase order to ${String(patch.status)}`);
  return ok;
}

/**
 * Whether a work order write sets `require_scan` (contracts §89.2): a create naming anything but
 * `none`, an update changing it (the same value again is no change).
 */
function setsRequireScan(action: WriteAction, row: Row, patch: Row | undefined): boolean {
  if (action === "create") return row.require_scan != null && row.require_scan !== "none";
  if (action !== "update" || !patch || !("require_scan" in patch)) return false;
  return (patch.require_scan ?? "none") !== (row.require_scan ?? "none");
}

/** Retract: authors may retract their own rows; managers and admins any row they can reach. */
function retractDecision(actor: Actor, role: Role, entity: EntityName, original: Row): Decision {
  if (atLeast(role, "manager")) return ok;
  if (original.by === actor.person_id) return ok;
  return deny(`${role} may retract only own ${entity} rows`);
}

// Custom roles (contracts §118) ----------------------------------------------------------------

/** The reason of a switch's refusal starts with this code; Needs attention reads it (contracts §118.6). */
export const ROLE_SWITCH_OFF = "role_switch_off";

/**
 * The refusal for a capability a custom role has turned off (contracts §118.3): the code, the key,
 * and a sentence that holds « may not » but never «may not change» (an old phone's `parseReason`
 * reads field names after that).
 */
export function roleSwitchOffReason(key: RoleSwitch): string {
  return `${ROLE_SWITCH_OFF}: ${key}: this role may not ${SWITCH_PHRASES[key]}`;
}

const NO_SWITCHES: ReadonlySet<RoleSwitch> = new Set();

/**
 * The switches turned off for the actor at one site (contracts §118.3): none for an admin, for a
 * site outside the actor's sites or without a list; unknown keys dropped. A key that does not apply
 * to the role held there still counts — it only ever takes away.
 */
export function switchesAt(actor: Actor, siteId: unknown): ReadonlySet<RoleSwitch> {
  const lists = actor.site_switches;
  if (!lists || typeof siteId !== "string" || !Object.hasOwn(lists, siteId)) return NO_SWITCHES;
  const role = roleAt(actor, siteId);
  if (role === null || role === "admin") return NO_SWITCHES;
  const keys = (lists[siteId] ?? []).filter(isRoleSwitch);
  return keys.length > 0 ? new Set(keys) : NO_SWITCHES;
}

/** Sites where the actor holds their highest role: the sites whose switches org-wide rows take. */
function highestSites(actor: Actor): string[] {
  return actor.site_ids.filter((site) => roleAt(actor, site) === actor.role);
}

/** The switches off in a scope: at one site, or the union over the highest-role sites. */
function switchesOfScope(actor: Actor, scope: Scope, into: Set<RoleSwitch>): void {
  const sites = scope === HIGHEST ? highestSites(actor) : [scope];
  for (const site of sites) for (const key of switchesAt(actor, site)) into.add(key);
}

/**
 * Whether a switch is off for the actor — at a site, or (`null`: org-wide rows, all-sites views) at
 * any of the sites where they hold their highest role (contracts §118.3).
 */
export function switchedOff(actor: Actor, key: RoleSwitch, siteId: string | null): boolean {
  // A key that is not offered (`see_costs`, review M3) is never off, whatever a stored list says.
  if (!SWITCH_OFFERED[key] || !actor.site_switches) return false;
  if (siteId !== null) return switchesAt(actor, siteId).has(key);
  return highestSites(actor).some((site) => switchesAt(actor, site).has(key));
}

/**
 * Whether the actor sees costs, prices and pay rates (contracts §118.5) at a site, or (`null`) across
 * their sites: operators never; viewers, technicians and up unless «See costs» is off at that site.
 * For all sites (org-wide rows, all-sites reports) it is true only if there is at least one site where
 * the role reads like a technician and «See costs» is on at EVERY such site — an output that mixes
 * sites must not show the money of one that hides it. A display rule, not a read rule — the rows keep
 * their money columns on the person's device. It reads the stored switches itself (`switchesAt`):
 * `switchedOff` answers false for a key that is not offered, and this is the base of the later track
 * that offers it (nothing calls it in this wave).
 */
export function seesCosts(actor: Actor, siteId: string | null): boolean {
  const hidden = (site: string) => switchesAt(actor, site).has("see_costs");
  if (siteId !== null) return readsLikeTechnician(roleAt(actor, siteId)) && !hidden(siteId);
  const shown = actor.site_ids.filter((site) => readsLikeTechnician(roleAt(actor, site)));
  return shown.length > 0 && shown.every((site) => !hidden(site));
}

/**
 * The sites, of the actor's, where they see costs (`seesCosts` at each). A file or a screen that is
 * money all through (the costs-by-GL export, labour, other costs; contracts §122.7) holds these sites
 * and no others: a site where the person is an operator is not in «All sites».
 */
export function moneySiteIds(actor: Actor): string[] {
  return actor.site_ids.filter((site) => seesCosts(actor, site));
}

const FINISHED_STATUSES: ReadonlySet<unknown> = new Set(["done", "closed"]);

/** Whether the parent is a done or closed work order (what a custom field value sits on, contracts §118.2). */
function isFinishedWorkOrder(parent: { entity: EntityName; row: Row } | "unresolved" | undefined) {
  return (
    parent !== undefined &&
    parent !== "unresolved" &&
    parent.entity === "work_order" &&
    FINISHED_STATUSES.has(parent.row.status)
  );
}

/** The record a custom value is moved onto (`entity` / `entity_id` named by the patch), when it resolves. */
function movedValueParent(
  row: Row,
  patch: Row | undefined,
  ctx: ReadContext,
): { entity: EntityName; row: Row } | null {
  if (!patch || (typeof patch.entity_id !== "string" && typeof patch.entity !== "string"))
    return null;
  const moved = {
    entity: typeof patch.entity === "string" ? patch.entity : row.entity,
    entity_id: typeof patch.entity_id === "string" ? patch.entity_id : row.entity_id,
  };
  const parent = parentOf("custom_field_value", moved, ctx);
  return parent && parent !== "unresolved" ? parent : null;
}

/**
 * Whether a return is tied to a work order the actor may use parts on (contracts §118.2,
 * `adjust_stock`): its `work_order_id` resolves to a work order the actor may update (the rule that
 * lets them log time and costs on it). A return tied to none, to one that does not resolve, or to one
 * of a site they do not hold is free-form stock movement.
 */
function returnedToUsableWorkOrder(actor: Actor, row: Row, ctx: ReadContext): boolean {
  const id = str(row.work_order_id);
  const wo = id ? ctx.parent?.("work_order", id) : undefined;
  return wo !== undefined && canWrite(actor, "work_order", "update", wo, {}, ctx).ok;
}

const DECIDED: ReadonlySet<unknown> = new Set(["approved", "rejected"]);
const USE_REASONS: ReadonlySet<unknown> = new Set(["consumption", "return"]);
const ADJUST_REASONS: ReadonlySet<unknown> = new Set([
  "receipt",
  "adjustment",
  "transfer",
  "count",
]);

/** Whether the op is a create, update or delete (what an editable entity's «every action» is). */
const isEditableAction = (action: WriteAction) =>
  action === "create" || action === "update" || action === "delete";

/** A switch's «Takes away» (contracts §118.2): whether the write is one the switch removes. */
type TakesAway = (
  entity: EntityName,
  action: WriteAction,
  row: Row,
  patch: Row | undefined,
  ctx: ReadContext,
  actor: Actor,
) => boolean;

/** Every action on these entities. */
const everyActionOn =
  (...entities: EntityName[]): TakesAway =>
  (entity) =>
    entities.includes(entity);

/** The `wo_status_transition` append that moves a work order between the given statuses. */
const transition =
  (from: (s: unknown) => boolean, to: (s: unknown) => boolean): TakesAway =>
  (entity, action, row) =>
    entity === "wo_status_transition" &&
    action === "append" &&
    from(row.from_status) &&
    to(row.to_status);

/** A decision of an approval or a PO approval that `approved` or `rejected` — appended or retracted. */
const decided =
  (approvalEntity: "approval" | "po_approval"): TakesAway =>
  (entity, action, row) =>
    entity === approvalEntity &&
    (action === "append" || action === "retract") &&
    DECIDED.has(row.decision);

const TAKES_AWAY: Readonly<Record<RoleSwitch, TakesAway>> = {
  create_work_orders: (entity, action) => entity === "work_order" && action === "create",
  close_work_orders: (entity, action, row, patch, ctx, actor) =>
    (entity === "work_order" &&
      action === "update" &&
      patch?.status === "closed" &&
      row.status !== "closed") ||
    transition(
      (from) => from !== "closed",
      (to) => to === "closed",
    )(entity, action, row, patch, ctx, actor),
  reopen_work_orders: (entity, action, row, patch, ctx, actor) =>
    (entity === "work_order" &&
      action === "update" &&
      FINISHED_STATUSES.has(row.status) &&
      patch?.status === "open") ||
    transition(
      (from) => FINISHED_STATUSES.has(from),
      (to) => to === "open",
    )(entity, action, row, patch, ctx, actor),
  edit_finished_work_orders: (entity, action, row, patch, ctx) => {
    if (entity === "work_order") {
      if (action !== "update" || !FINISHED_STATUSES.has(row.status)) return false;
      // A status move carries its stamps (closed_at, closed_by, the hold fields); the same keys
      // without the move would rewrite who closed the work order and when — an edit. Only
      // updated_at is free without one.
      const moves = patch?.status !== undefined && patch.status !== row.status;
      return onlyFields(patch, moves ? FINISHED_WO_MOVE_FIELDS : ["updated_at"]).length > 0;
    }
    // A new answer on the checklist of a done or closed work order (a correction is a new answer);
    // comments, files, time and costs on it stay allowed (decision 10).
    if (entity === "checklist_result")
      return (
        (action === "append" || action === "retract") &&
        isFinishedWorkOrder(parentOf(entity, row, ctx))
      );
    if (entity !== "custom_field_value" || !isEditableAction(action)) return false;
    // The record the value sits on — and, for a value moved to another record, the one it moves to.
    if (isFinishedWorkOrder(parentOf(entity, row, ctx))) return true;
    const target = movedValueParent(row, patch, ctx);
    return isFinishedWorkOrder(target ?? undefined);
  },
  approve_work_orders: decided("approval"),
  delete_records: (entity, action) => action === "delete" && DELETE_SWITCH_ENTITIES.has(entity),
  triage_requests: (entity, action, row, patch) =>
    entity === "request" &&
    ((action === "update" &&
      patchKeys(patch).some((k) => REQUEST_TRIAGE_FIELDS.includes(k as never))) ||
      (action === "create" && REQUEST_TRIAGE_FIELDS.some((k) => k !== "status" && row[k] != null))),
  use_parts: (entity, action, row) =>
    (entity === "inventory_movement" &&
      (action === "append" || action === "retract") &&
      USE_REASONS.has(row.reason)) ||
    (entity === "part_reservation" && isEditableAction(action)),
  adjust_stock: (entity, action, row, _patch, ctx, actor) =>
    (entity === "inventory_movement" &&
      (action === "append" || action === "retract") &&
      (ADJUST_REASONS.has(row.reason) ||
        // A return has no sign rule: one not tied to a work order the person may use parts on moves
        // stock like an adjustment does.
        (row.reason === "return" && !returnedToUsableWorkOrder(actor, row, ctx)))) ||
    (entity === "stock_count" && isEditableAction(action)),
  edit_parts: everyActionOn(
    "part",
    "part_compatibility",
    "part_site_limits",
    "part_storeroom_limits",
    "storeroom",
  ),
  write_purchase_orders: (entity, action) =>
    (entity === "purchase_order" || entity === "purchase_order_line") && isEditableAction(action),
  approve_purchase_orders: decided("po_approval"),
  edit_pm: everyActionOn("pm_schedule", "procedure", "work_order_template"),
  edit_assets: everyActionOn("asset", "location", "floor_plan_pin", "meter", "asset_template"),
  edit_vendors: everyActionOn("vendor", "vendor_part", "vendor_document"),
  // A display switch (contracts §118.5): it takes nothing away from the matrix.
  see_costs: () => false,
};

/**
 * What a custom role has turned off (contracts §118.3), asked only after the base rule said yes — it
 * can only refuse. The switches are the union over the sites that decided the write (the row's site,
 * its parent's, the highest-role sites for an org-wide row, and a move's target); the first key in
 * catalog order that is off there and matches the write names the refusal.
 */
function takeAway(
  actor: Actor,
  entity: EntityName,
  action: WriteAction,
  row: Row,
  patch: Row | undefined,
  ctx: ReadContext,
): Decision {
  if (!actor.site_switches) return ok;
  const off = new Set<RoleSwitch>();
  switchesOfScope(actor, decidingScope(actor, entity, row, ctx), off);
  // A move re-decides at the target site (or org-wide): its switches apply there too.
  if (
    patch &&
    "site_id" in patch &&
    patch.site_id !== row.site_id &&
    !ADMIN_TABLES.has(entity) &&
    TABLES[entity].siteColumn !== null
  ) {
    const orgWide = ORG_WIDE_CAPABLE.has(entity) && patch.site_id == null;
    const target = patch.site_id;
    switchesOfScope(
      actor,
      !orgWide && typeof target === "string" && actor.site_ids.includes(target) ? target : HIGHEST,
      off,
    );
  }
  // A custom value moved onto another record is decided where the record it moves to sits too.
  if (entity === "custom_field_value" && action === "update" && patch) {
    const target = movedValueParent(row, patch, ctx);
    if (target) switchesOfScope(actor, decidingScope(actor, target.entity, target.row, ctx), off);
  }
  if (off.size === 0) return ok;
  for (const key of ROLE_SWITCHES) {
    if (off.has(key) && TAKES_AWAY[key](entity, action, row, patch, ctx, actor))
      return deny(roleSwitchOffReason(key));
  }
  return ok;
}

/**
 * Server-only tables (person_secret, session, node, blobs, ops, epochs, counters) are managed
 * by the server itself. Dedicated admin endpoints (list nodes, revoke sessions, reset a PIN)
 * check this instead of `canRead` / `canWrite`, which always deny them.
 */
export function canAdminister(actor: Actor, entity: EntityName): boolean {
  return actor.role === "admin" && TABLES[entity].kind === "server-only";
}
