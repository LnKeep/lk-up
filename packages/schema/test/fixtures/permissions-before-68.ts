// The permission matrix as it was before contracts §68 (commit 04fbddd), frozen as the regression
// guard of the per-site roles: with every site at the same role, today's matrix must answer exactly
// as this one did. Never edit it to make a test pass.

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
 * - everyone: their own notifications, read-only except `read_at` (contracts §25); only the
 *   server creates them. Categories are read by everyone and written by managers and up
 *   (contracts §28).
 * - downtime (contracts §29): read by whoever reads the asset's site; every role records a stop
 *   in their sites (an operator only as themselves) and ends the ones they reported (only
 *   `ended_at` and `note`); technicians and up edit any; managers and up delete.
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
 * - custom fields (contracts §41): the definitions are read by everyone (operators see asset
 *   details too) and written by administrators; a value is read with its parent record and
 *   created, updated or deleted by whoever may update that record (an operator only on a work
 *   order assigned to them).
 * - procedures (contracts §53): a site's procedures are read by technicians and up of that site,
 *   an org-wide one (`site_id` null) by every technician and up; operators never (they see only
 *   the copy on their work order). Managers and up write them: a site's one a manager of that
 *   site, an org-wide one any manager.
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
 */

import type { SqlValue } from "../../src/driver.ts";
import { type EntityName, isEntityName, TABLES } from "../../src/registry.ts";
import { MOVEMENT_REASONS, ROLES } from "../../src/tables/index.ts";
import { OPERATOR_DOWNTIME_FIELDS } from "../../src/zod/downtime.ts";
import type { MovementReason, Role } from "../../src/zod/enums.ts";
import { RECIPIENT_NOTIFICATION_FIELDS } from "../../src/zod/notifications.ts";
import { SELF_PERSON_FIELDS } from "../../src/zod/people.ts";
import { REPORTER_REQUEST_FIELDS, REQUEST_TRIAGE_FIELDS } from "../../src/zod/requests.ts";
import { OPERATOR_WO_FIELDS } from "../../src/zod/work.ts";

export type { Role };
export { ROLES };

export interface Actor {
  person_id: string;
  /** Role of the current session (a person has one membership per site, plan 4.4). */
  role: Role;
  /** Sites the session's memberships cover. */
  site_ids: readonly string[];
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

/** Whether `personId` is one of the work order's helpers (`helper_ids`, contracts §40). */
export function isHelper(row: Row, personId: string): boolean {
  const ids = row.helper_ids;
  return Array.isArray(ids) && ids.includes(personId);
}

/** The assignee or a helper of the work order: who works on it besides the technicians. */
function worksOn(row: Row, personId: string): boolean {
  return row.assignee_id === personId || isHelper(row, personId);
}

function atLeast(role: Role, minimum: Role): boolean {
  return ROLES.indexOf(role) >= ROLES.indexOf(minimum);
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
  const admin = actor.role === "admin";

  switch (entity) {
    case "org":
    case "category":
    case "failure_code":
    case "custom_field_def":
      return true;
    case "site":
      return admin || inSites(actor, row.id);
    case "location":
    case "asset":
    case "downtime_event":
      return inSites(actor, row.site_id);
    case "work_order":
      // Contracts §40: an operator also reads the work orders they help on.
      if (!inSites(actor, row.site_id)) return false;
      return actor.role !== "operator" || worksOn(row, actor.person_id);
    case "request":
      // Contracts §22: an operator sees what they reported; technicians and up every request
      // of their sites (anonymous ones included).
      if (!inSites(actor, row.site_id)) return false;
      return actor.role !== "operator" || row.reporter_id === actor.person_id;
    case "inventory_movement":
    case "part":
    case "part_compatibility":
    case "storeroom":
      // Contracts §35 with the phase-1 movements: no inventory for operators (plan 4.1).
      return actor.role !== "operator" && inSites(actor, row.site_id);
    case "pm_schedule":
      // Contracts §24: technicians and up see the schedules of their sites; operators do not.
      return actor.role !== "operator" && inSites(actor, row.site_id);
    case "component_instance":
    // Contracts §37: technicians and up see the components of their sites; operators do not.
    case "meter":
      // Contracts §38: like schedules — technicians and up in their sites.
      return actor.role !== "operator" && inSites(actor, row.site_id);
    case "procedure":
      // Contracts §53: technicians and up — a site's procedure in its site, an org-wide one
      // (`site_id IS NULL`) everywhere, like a category; operators never.
      return actor.role !== "operator" && (row.site_id == null || inSites(actor, row.site_id));
    case "person": {
      if (row.id === actor.person_id || admin) return true;
      if (actor.role === "operator") return false;
      const sites = ctx.personSites?.(str(row.id) ?? "") ?? [];
      return sites.some((s) => actor.site_ids.includes(s));
    }
    case "membership":
      if (admin || row.person_id === actor.person_id) return true;
      return actor.role !== "operator" && inSites(actor, row.site_id);
    case "notification":
      // Contracts §25: the recipient only, whatever the role (admins included).
      return typeof row.person_id === "string" && row.person_id === actor.person_id;
    case "saved_view":
      // Contracts §56: the owner only, whatever the role (admins included).
      return typeof row.person_id === "string" && row.person_id === actor.person_id;
    case "document":
      // Contracts §27: general documents for everyone of the site; restricted ones (§50) are
      // opened through the server's routes only (`canOpenRestricted`), never read through sync.
      return inSites(actor, row.site_id) && row.access_class !== "restricted";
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
    case "work_order_asset": {
      const parent = parentOf(entity, row, ctx);
      if (!parent || parent === "unresolved") return false;
      return canRead(actor, parent.entity, parent.row, ctx);
    }
    default:
      return false;
  }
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
 * of the document's site with a live grant; an operator never. False for a document that is not
 * restricted (it is replica data, not this rule's) or that was deleted. Pure: the server hands in
 * the document row and the grant rows it holds for the document.
 */
export function canOpenRestricted(actor: Actor, document: Row, grants: readonly Row[]): boolean {
  if (document.access_class !== "restricted" || document.deleted_at != null) return false;
  const documentId = str(document.id);
  if (!documentId) return false;
  if (actor.role === "admin") return true;
  if (actor.role === "operator") return false;
  if (!inSites(actor, document.site_id)) return false;
  return grants.some((g) => isLiveGrant(g, documentId, actor.person_id));
}

/**
 * SQL-side counterpart of `canRead` for bulk queries (bootstrap snapshots, FTS, AI corpus).
 * - `none`: nothing visible (server-only tables, operator on inventory).
 * - `all`: no restriction.
 * - `where`: a fragment over the entity's own columns, `?` placeholders in `params`.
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
  const spec = TABLES[entity];
  if (!spec.syncable) return { kind: "none" };
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  const sites = [...actor.site_ids];
  const siteList = sites.length ? sites.map(() => "?").join(", ") : "NULL";
  const admin = actor.role === "admin";

  switch (entity) {
    case "org":
    case "category":
    case "failure_code":
    case "custom_field_def":
      return { kind: "all" };
    case "site":
      return admin
        ? { kind: "all" }
        : { kind: "where", sql: `${col("id")} IN (${siteList})`, params: sites };
    case "location":
    case "asset":
    case "downtime_event":
      return { kind: "where", sql: `${col("site_id")} IN (${siteList})`, params: sites };
    case "work_order":
      // Contracts §40: `helper_ids` is a JSON array column; `json_each` reads it in SQLite.
      return actor.role === "operator"
        ? {
            kind: "where",
            sql: `${col("site_id")} IN (${siteList}) AND (${col("assignee_id")} = ? OR EXISTS (SELECT 1 FROM json_each(${col("helper_ids")}) WHERE json_each.value = ?))`,
            params: [...sites, actor.person_id, actor.person_id],
          }
        : { kind: "where", sql: `${col("site_id")} IN (${siteList})`, params: sites };
    case "request":
      return actor.role === "operator"
        ? {
            kind: "where",
            sql: `${col("site_id")} IN (${siteList}) AND ${col("reporter_id")} = ?`,
            params: [...sites, actor.person_id],
          }
        : { kind: "where", sql: `${col("site_id")} IN (${siteList})`, params: sites };
    case "inventory_movement":
    case "part":
    case "part_compatibility":
    case "storeroom":
    case "pm_schedule":
    case "component_instance":
    case "meter":
      return actor.role === "operator"
        ? { kind: "none" }
        : { kind: "where", sql: `${col("site_id")} IN (${siteList})`, params: sites };
    case "procedure":
      // Contracts §53: the explicit org-wide case beside the site's own.
      return actor.role === "operator"
        ? { kind: "none" }
        : {
            kind: "where",
            sql: `(${col("site_id")} IS NULL OR ${col("site_id")} IN (${siteList}))`,
            params: sites,
          };
    case "person":
      if (admin) return { kind: "all" };
      if (actor.role === "operator")
        return { kind: "where", sql: `${col("id")} = ?`, params: [actor.person_id] };
      return {
        kind: "where",
        sql: `(${col("id")} = ? OR ${col("id")} IN (SELECT person_id FROM membership WHERE site_id IN (${siteList}) AND deleted_at IS NULL))`,
        params: [actor.person_id, ...sites],
      };
    case "membership":
      if (admin) return { kind: "all" };
      if (actor.role === "operator")
        return { kind: "where", sql: `${col("person_id")} = ?`, params: [actor.person_id] };
      return {
        kind: "where",
        sql: `(${col("person_id")} = ? OR ${col("site_id")} IN (${siteList}))`,
        params: [actor.person_id, ...sites],
      };
    case "notification":
    case "saved_view":
      return { kind: "where", sql: `${col("person_id")} = ?`, params: [actor.person_id] };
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
    case "work_order_asset": {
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
 */
export function canWrite(
  actor: Actor,
  entity: EntityName,
  action: WriteAction,
  row: Row,
  patch?: Row,
  ctx: ReadContext = {},
): Decision {
  const spec = TABLES[entity];
  if (!spec.syncable) return deny(`${entity} is server-only and not writable through operations`);

  const editableAction = action === "create" || action === "update" || action === "delete";
  if (spec.kind === "editable" && !editableAction)
    return deny(`${entity} is editable: use create, update or delete`);
  if (spec.kind === "append-only" && editableAction)
    return deny(`${entity} is append-only: use append or retract`);

  const { role } = actor;
  const isAdmin = role === "admin";
  const self = actor.person_id;

  // Site scoping: operational rows must belong to one of the actor's sites. An org-wide
  // procedure (contracts §53: `site_id` null) belongs to every site, and a patch may make one so.
  const orgWide = (siteId: unknown) => entity === "procedure" && siteId == null;
  if (!ADMIN_TABLES.has(entity) && spec.siteColumn) {
    const site = siteOf(entity, row);
    if (!orgWide(row.site_id) && !inSites(actor, site))
      return deny(`${entity} row is outside the actor's sites`);
    if (patch && "site_id" in patch && !orgWide(patch.site_id) && !inSites(actor, patch.site_id))
      return deny("cannot move a row to a site outside the actor's sites");
  }

  switch (entity) {
    case "org":
      // Created once by the first-run seed (an admin through instance-signed ops), then updated.
      if (action === "delete") return deny("org cannot be deleted");
      return isAdmin ? ok : deny(`only admin may ${action} org`);

    case "site":
      if (isAdmin) return ok;
      if (role === "manager" && action === "update" && inSites(actor, row.id)) return ok;
      return deny(`${role} may not ${action} site`);

    case "location":
    case "asset":
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} ${entity}`);

    case "work_order": {
      if (action === "delete")
        return atLeast(role, "manager") ? ok : deny(`${role} may not delete work orders`);
      if (role !== "operator") return ok;
      if (action === "create") return deny("operator may not create work orders (use a request)");
      // Contracts §40: a helper moves the work order like the assignee.
      if (!worksOn(row, self))
        return deny("operator may only update work orders assigned to them or they help on");
      const extra = onlyFields(patch, OPERATOR_WO_FIELDS);
      if (extra.length) return deny(`operator may not change ${extra.join(", ")} on a work order`);
      return ok;
    }

    case "request": {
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
      if (row.reporter_id !== self) return deny(`${role} may only edit requests they reported`);
      if ((row.status ?? "new") !== "new")
        return deny("the reporter may edit a request only while it is new");
      const extra = onlyFields(patch, REPORTER_REQUEST_FIELDS);
      if (extra.length) return deny(`the reporter may not change ${extra.join(", ")} on a request`);
      return ok;
    }

    case "person": {
      if (isAdmin) return ok;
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
    case "pm_schedule":
      // Contracts §24: managers plan preventive maintenance; the server's generator writes its
      // bookkeeping (`next_due_at`, `last_work_order_id`) through instance-signed ops.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} PM schedules`);

    case "category":
      // Contracts §28: org-wide reference data, the manager's (no site to scope it by).
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} categories`);

    case "procedure":
      // Contracts §53: the manager's reference data — a site's one in that site (scoped above), an
      // org-wide one by any manager, like a category.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} procedures`);
    case "failure_code":
      // Contracts §55: org-wide reference data like categories, the manager's.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} failure codes`);

    case "downtime_event": {
      // Contracts §29: a stop is recorded by whoever sees it (an operator only as themselves);
      // the reporter may end it and say what happened; technicians and up edit any; deleting a
      // record of the plant's downtime is the manager's.
      if (action === "delete")
        return atLeast(role, "manager") ? ok : deny(`${role} may not delete downtime events`);
      if (role !== "operator") return ok;
      if (action === "create") {
        return row.reported_by === self
          ? ok
          : deny("operator may record downtime only as themselves");
      }
      if (row.reported_by !== self)
        return deny("operator may only update downtime events they reported");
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
      return retractDecision(actor, entity, row);
    }

    case "meter":
      // Contracts §38: managers and up keep the meters of their sites.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} meters`);

    case "custom_field_def":
      // Contracts §41: org-wide reference data, the administrator's.
      return isAdmin ? ok : deny(`only admin may ${action} custom field definitions`);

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
      // Contracts §35: the catalog and what fits where are the manager's reference data.
      return atLeast(role, "manager") ? ok : deny(`${role} may not ${action} ${entity}`);

    case "storeroom":
      // Contracts §35, decision 3: one per site, made by the server (instance-signed ops bypass
      // this matrix); a manager may rename it; nobody deletes a site's storeroom.
      if (action === "create") return deny("storerooms are created by the server only");
      if (action === "delete") return deny("a site's storeroom cannot be deleted");
      return atLeast(role, "manager") ? ok : deny(`${role} may not update the storeroom`);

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
      return retractDecision(actor, entity, row);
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
      if (action === "append") return ok;
      return retractDecision(actor, entity, row);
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
      return retractDecision(actor, entity, row);
    }

    default:
      return deny(`no rule for ${entity}`);
  }
}

/** Retract: authors may retract their own rows; managers and admins any row they can reach. */
function retractDecision(actor: Actor, entity: EntityName, original: Row): Decision {
  if (atLeast(actor.role, "manager")) return ok;
  if (original.by === actor.person_id) return ok;
  return deny(`${actor.role} may retract only own ${entity} rows`);
}

/**
 * Server-only tables (person_secret, session, node, blobs, ops, epochs, counters) are managed
 * by the server itself. Dedicated admin endpoints (list nodes, revoke sessions, reset a PIN)
 * check this instead of `canRead` / `canWrite`, which always deny them.
 */
export function canAdminister(actor: Actor, entity: EntityName): boolean {
  return actor.role === "admin" && TABLES[entity].kind === "server-only";
}
