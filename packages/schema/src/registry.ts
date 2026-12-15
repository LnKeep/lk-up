import { getTableColumns, getTableName } from "drizzle-orm";
import { getTableConfig, type SQLiteTable } from "drizzle-orm/sqlite-core";
import * as tables from "./tables/index.ts";

/**
 * Entity classes (plan 5.2):
 * - `editable`: per-field last-writer-wins via `_clocks`; ops create / update / delete.
 * - `append-only`: immutable facts; ops append / retract (a new row with `retracts`).
 * - `server-only`: never travels through sync; the server writes it directly.
 */
export type EntityKind = "editable" | "append-only" | "server-only";

/** How a dependent row finds the parent that decides its visibility (permissions). */
export type ParentRef =
  | { readonly entity: string; readonly idColumn: string }
  | { readonly entityColumn: string; readonly idColumn: string };

export interface TableSpec<Name extends string = string, Kind extends EntityKind = EntityKind> {
  readonly name: Name;
  readonly kind: Kind;
  readonly table: SQLiteTable;
  /** Rows (and ops about them) travel through push / pull / bootstrap. */
  readonly syncable: boolean;
  /** Editable only: columns merged field by field under `_clocks`. */
  readonly lwwFields?: readonly string[];
  /** Column holding the site id (`"id"` for `site` itself); null when not site-scoped. */
  readonly siteColumn: string | null;
  /** Dependent rows (comment, transition, attachment) inherit visibility from this parent. */
  readonly parent?: ParentRef;
}

const NOT_LWW = new Set(["id", "created_at", "_clocks"]);

function lwwFieldsOf(table: SQLiteTable): readonly string[] {
  return Object.keys(getTableColumns(table)).filter((name) => !NOT_LWW.has(name));
}

function editable<N extends string>(
  name: N,
  table: SQLiteTable,
  siteColumn: string | null,
  parent?: ParentRef,
): TableSpec<N, "editable"> {
  const spec: TableSpec<N, "editable"> = {
    name,
    kind: "editable",
    table,
    syncable: true,
    lwwFields: lwwFieldsOf(table),
    siteColumn,
  };
  return parent ? { ...spec, parent } : spec;
}

function appendOnly<N extends string>(
  name: N,
  table: SQLiteTable,
  siteColumn: string | null,
  parent?: ParentRef,
): TableSpec<N, "append-only"> {
  return parent
    ? { name, kind: "append-only", table, syncable: true, siteColumn, parent }
    : { name, kind: "append-only", table, syncable: true, siteColumn };
}

function serverOnly<N extends string>(name: N, table: SQLiteTable): TableSpec<N, "server-only"> {
  return { name, kind: "server-only", table, syncable: false, siteColumn: null };
}

/**
 * Every table in the schema, keyed by SQL name. The sync engine (packages/sync) iterates this
 * to know which entities it may apply ops to and how; the server uses it for the pull filter
 * and for the write matrix; migrations tests check that each table exists.
 */
export const TABLES = {
  // Editable
  org: editable("org", tables.org, null),
  site: editable("site", tables.site, "id"),
  location: editable("location", tables.location, "site_id"),
  asset: editable("asset", tables.asset, "site_id"),
  // Contracts §102.6: pins on a location's floor plan, read and written like the location.
  floor_plan_pin: editable("floor_plan_pin", tables.floor_plan_pin, "site_id"),
  work_order: editable("work_order", tables.work_order, "site_id"),
  request: editable("request", tables.request, "site_id"),
  pm_schedule: editable("pm_schedule", tables.pm_schedule, "site_id"),
  // Org-wide like the org itself: every site reads the same list (contracts §28).
  category: editable("category", tables.category, null),
  // Contracts §55: failure codes, org-wide reference data like categories.
  failure_code: editable("failure_code", tables.failure_code, null),
  downtime_event: editable("downtime_event", tables.downtime_event, "site_id"),
  person: editable("person", tables.person, null),
  membership: editable("membership", tables.membership, "site_id"),
  // Contracts §118.1: custom roles — org-wide (no site), an admin catalog read by everyone.
  custom_role: editable("custom_role", tables.custom_role, null),
  // Person-scoped, not site-scoped: the recipient reads their own (contracts §25).
  notification: editable("notification", tables.notification, null),
  // Contracts §27: a document of a site; its links carry the document's site and are seen with it.
  document: editable("document", tables.document, "site_id"),
  document_link: editable("document_link", tables.document_link, "site_id", {
    entity: "document",
    idColumn: "document_id",
  }),
  // Contracts §37: a serial-numbered component of a site; its installation records are read with it.
  component_instance: editable("component_instance", tables.component_instance, "site_id"),
  // Contracts §38: a meter of an asset, site-scoped; its readings are read with it.
  meter: editable("meter", tables.meter, "site_id"),
  // Contracts §35: the parts catalog, "fits that machine" rows and the one storeroom of a site;
  // all site-scoped, read by technicians and up.
  part: editable("part", tables.part, "site_id"),
  part_compatibility: editable("part_compatibility", tables.part_compatibility, "site_id", {
    entity: "part",
    idColumn: "part_id",
  }),
  // Contracts §94.1: an org-wide part's minimum and maximum at one site, read and written by the
  // role at the row's own site (no parent: the org-wide part would hand the decision to the
  // highest role, and a site's stock policy is that site's manager's).
  part_site_limits: editable("part_site_limits", tables.part_site_limits, "site_id"),
  storeroom: editable("storeroom", tables.storeroom, "site_id"),
  // Contracts §100.5: a part's minimum and maximum in one storeroom — like `part_site_limits`, by
  // the role at the row's own site (no parent).
  part_storeroom_limits: editable("part_storeroom_limits", tables.part_storeroom_limits, "site_id"),
  // Contracts §105.1: a work order's reservation of a part in a storeroom — by the role at the row's
  // site (the work order's), no parent: read and written like the movements it is consumed by.
  part_reservation: editable("part_reservation", tables.part_reservation, "site_id"),
  // Contracts §103.1: a site's purchase orders and their lines (`site_id` denormalised from the
  // order), read like inventory by the role at the row's own site (no parent).
  purchase_order: editable("purchase_order", tables.purchase_order, "site_id"),
  purchase_order_line: editable("purchase_order_line", tables.purchase_order_line, "site_id"),
  // Contracts §41: custom field definitions are org-wide like categories; a value carries its
  // parent's site and is read with the parent (an asset or a work order).
  custom_field_def: editable("custom_field_def", tables.custom_field_def, null),
  custom_field_value: editable("custom_field_value", tables.custom_field_value, "site_id", {
    entityColumn: "entity",
    idColumn: "entity_id",
  }),
  // Contracts §53: the procedure library — a site's procedures, or org-wide ones (`site_id` null,
  // read by every site like categories; `permissions.ts` has the explicit case).
  procedure: editable("procedure", tables.procedure, "site_id"),
  // Contracts §56: a person's saved list views, person-scoped like notifications (the owner only).
  saved_view: editable("saved_view", tables.saved_view, null),
  // Contracts §91.2: saved reports and dashboards — their owner's, shared with the managers of
  // `site_id` (null: every manager); `permissions.ts` has the explicit case.
  saved_report: editable("saved_report", tables.saved_report, "site_id"),
  dashboard: editable("dashboard", tables.dashboard, "site_id"),
  // Contracts §69: teams — a site's, or org-wide ones (`site_id` null, contracts §68.3), read like
  // procedures (`permissions.ts` has the explicit case).
  team: editable("team", tables.team, "site_id"),
  // Contracts §84: vendors — a site's, or org-wide ones (`site_id` null, §68.3), read like
  // procedures (`permissions.ts` has the explicit case).
  vendor: editable("vendor", tables.vendor, "site_id"),
  // Contracts §101: a part's offers from vendors and a vendor's documents — the offer's scope or
  // the vendor's (`site_id` null = org-wide), read and written like vendors.
  vendor_part: editable("vendor_part", tables.vendor_part, "site_id"),
  vendor_document: editable("vendor_document", tables.vendor_document, "site_id"),
  // Contracts §122: GL codes — a site's, or org-wide ones (`site_id` null, §68.3), read like vendors;
  // a site's yearly budgets (`site_id` NOT NULL), read like inventory (`permissions.ts` has both).
  gl_code: editable("gl_code", tables.gl_code, "site_id"),
  budget: editable("budget", tables.budget, "site_id"),
  // Contracts §77: work order templates — a site's, or org-wide ones (`site_id` null, §68.3), read
  // like procedures (`permissions.ts` has the explicit case).
  work_order_template: editable("work_order_template", tables.work_order_template, "site_id"),
  // Contracts §78.5: configurable hold reasons — a site's, or org-wide ones (`site_id` null,
  // §68.3), read by everyone with a role where they apply (`permissions.ts` has the explicit case).
  hold_reason_def: editable("hold_reason_def", tables.hold_reason_def, "site_id"),
  // Contracts §86.1: configurable downtime reasons — the §78.5 pattern: a site's, or org-wide ones
  // (`site_id` null, §68.3), read by everyone with a role where they apply.
  downtime_reason_def: editable("downtime_reason_def", tables.downtime_reason_def, "site_id"),
  // Contracts §85: asset templates — a site's, or org-wide ones (`site_id` null, §68.3), read and
  // written like work order templates (`permissions.ts` has the explicit case).
  asset_template: editable("asset_template", tables.asset_template, "site_id"),
  // Contracts §87: skills — a site's, or org-wide ones (`site_id` null, §68.3), read by everyone of
  // the scope like a category; a person's certifications belong to the person, not to a site
  // (`permissions.ts` reads them through the person's sites).
  skill: editable("skill", tables.skill, "site_id"),
  person_certification: editable("person_certification", tables.person_certification, null),
  // Contracts §88: a site's shifts and its roster (who works which shift from when to when).
  shift: editable("shift", tables.shift, "site_id"),
  shift_assignment: editable("shift_assignment", tables.shift_assignment, "site_id"),
  // Contracts §64: a person's timer on a work order, read with the work order.
  work_timer: editable("work_timer", tables.work_timer, "site_id", {
    entity: "work_order",
    idColumn: "work_order_id",
  }),
  // Contracts §62: a round's extra assets, read and written with their work order like its
  // checklist answers.
  work_order_asset: editable("work_order_asset", tables.work_order_asset, "site_id", {
    entity: "work_order",
    idColumn: "work_order_id",
  }),
  // Contracts §106.1: a tool — an asset lent out from its crib; read by every role of its site.
  tool: editable("tool", tables.tool, "site_id"),
  // Contracts §104.1: an inventory count session of one storeroom; read like the storeroom.
  stock_count: editable("stock_count", tables.stock_count, "site_id"),
  // Append-only
  wo_status_transition: appendOnly("wo_status_transition", tables.wo_status_transition, null, {
    entity: "work_order",
    idColumn: "work_order_id",
  }),
  // Contracts §78.2: approvals of a work order, read with it; `site_id` denormalised.
  approval: appendOnly("approval", tables.approval, "site_id", {
    entity: "work_order",
    idColumn: "work_order_id",
  }),
  // Contracts §103.4: approvals of a purchase order, read with it; `site_id` denormalised.
  po_approval: appendOnly("po_approval", tables.po_approval, "site_id", {
    entity: "purchase_order",
    idColumn: "purchase_order_id",
  }),
  // Contracts §97.1: links between work orders; the `from` work order is the registry's parent
  // (the deciding site), and `permissions.ts` reads the `to` one too — a link is read only by
  // someone who reads both. `site_id` denormalised from `from`.
  wo_link: appendOnly("wo_link", tables.wo_link, "site_id", {
    entity: "work_order",
    idColumn: "from_id",
  }),
  comment: appendOnly("comment", tables.comment, null, {
    entityColumn: "entity",
    idColumn: "entity_id",
  }),
  inventory_movement: appendOnly("inventory_movement", tables.inventory_movement, "site_id"),
  attachment_link: appendOnly("attachment_link", tables.attachment_link, null, {
    entityColumn: "entity",
    idColumn: "entity_id",
  }),
  checklist_result: appendOnly("checklist_result", tables.checklist_result, null, {
    entity: "work_order",
    idColumn: "work_order_id",
  }),
  document_revision: appendOnly("document_revision", tables.document_revision, null, {
    entity: "document",
    idColumn: "document_id",
  }),
  installation_record: appendOnly("installation_record", tables.installation_record, "site_id", {
    entity: "component_instance",
    idColumn: "instance_id",
  }),
  meter_reading: appendOnly("meter_reading", tables.meter_reading, "site_id", {
    entity: "meter",
    idColumn: "meter_id",
  }),
  // Contracts §40: time worked and other costs of a work order, read with it.
  labor_entry: appendOnly("labor_entry", tables.labor_entry, "site_id", {
    entity: "work_order",
    idColumn: "work_order_id",
  }),
  additional_cost: appendOnly("additional_cost", tables.additional_cost, "site_id", {
    entity: "work_order",
    idColumn: "work_order_id",
  }),
  // Contracts §89: a scan of a machine's label (or a manager's confirmation by hand) for a work
  // order, read with the work order.
  scan_confirmation: appendOnly("scan_confirmation", tables.scan_confirmation, "site_id", {
    entity: "work_order",
    idColumn: "work_order_id",
  }),
  // Contracts §106.2: who took a tool and who brought it back; a check-in is read with the
  // checkout it closes.
  tool_checkout: appendOnly("tool_checkout", tables.tool_checkout, "site_id"),
  tool_checkin: appendOnly("tool_checkin", tables.tool_checkin, "site_id", {
    entity: "tool_checkout",
    idColumn: "checkout_id",
  }),
  // Contracts §108.6: the server's record of a password confirmed for a signature, read with the
  // work order, written by the server only.
  signature_proof: appendOnly("signature_proof", tables.signature_proof, "site_id", {
    entity: "work_order",
    idColumn: "work_order_id",
  }),
  // Contracts §107.1: the requester's «did it help?» answer — site-scoped on its own (read by its
  // author and the site's managers, not through the request).
  request_feedback: appendOnly("request_feedback", tables.request_feedback, "site_id"),
  // Contracts §104.2: who counted how many of a part in a count session, and when.
  stock_count_line: appendOnly("stock_count_line", tables.stock_count_line, "site_id"),
  // Contracts §170: a check of a machine an operator ran from the scan — one row per run, born
  // complete; read by every role of its site, appended as oneself by operators and up.
  inspection: appendOnly("inspection", tables.inspection, "site_id"),
  // Server-only (plan 5.5, 5.11): secrets, sessions, node registry, blob bookkeeping,
  // and the sync infrastructure itself (ops, epochs, counters). Clients keep their own
  // `ops` copy, but never receive these as entity rows.
  person_secret: serverOnly("person_secret", tables.person_secret),
  audit: serverOnly("audit", tables.audit),
  session: serverOnly("session", tables.session),
  invite: serverOnly("invite", tables.invite),
  // Contracts §65.1: password reset links, like invites never synced.
  password_reset: serverOnly("password_reset", tables.password_reset),
  pair_request: serverOnly("pair_request", tables.pair_request),
  // Contracts §90: which paired devices are shared stations, and for which site.
  station: serverOnly("station", tables.station),
  // Contracts §99: the signer node's private key, and the contractor links (token hashes only).
  signer_key: serverOnly("signer_key", tables.signer_key),
  contractor_link: serverOnly("contractor_link", tables.contractor_link),
  // Contracts §107.4: the survey links mailed to anonymous requesters (token hashes only).
  survey_link: serverOnly("survey_link", tables.survey_link),
  // Contracts §115: the API tokens (hash and node key, never the secret) and the idempotency keys
  // of the REST API v1.
  api_token: serverOnly("api_token", tables.api_token),
  api_idempotency: serverOnly("api_idempotency", tables.api_idempotency),
  // Contracts §146: the LK On devices connected to an asset (token hashes only) and their event receipts.
  lk_device_link: serverOnly("lk_device_link", tables.lk_device_link),
  lk_device_event: serverOnly("lk_device_event", tables.lk_device_event),
  // Contracts §181.3: the finding behind a stop, one row per stop (the first of three events).
  lk_device_stop_context: serverOnly("lk_device_stop_context", tables.lk_device_stop_context),
  // Contracts §189.2: part numbers of the machine's drawing a manager hid, by asset.
  lk_drawing_part_hidden: serverOnly("lk_drawing_part_hidden", tables.lk_drawing_part_hidden),
  // Contracts §160: the wall boards (token hashes only) — a screen with no sign-in, one site each.
  board_device: serverOnly("board_device", tables.board_device),
  // Contracts §91.3: saved reports mailed on a schedule, and each sending (derived ids).
  report_schedule: serverOnly("report_schedule", tables.report_schedule),
  report_sending: serverOnly("report_sending", tables.report_sending),
  // Contracts §50: who may open a restricted document; written by the admin endpoints only.
  document_grant: serverOnly("document_grant", tables.document_grant),
  // Contracts §55: when the server saw a stop start and end, and the managers' choices.
  downtime_seen: serverOnly("downtime_seen", tables.downtime_seen),
  // Contracts §116: outgoing webhooks, their deliveries and the log followers' cursors. Carried by
  // the snapshot, never synced.
  log_cursor: serverOnly("log_cursor", tables.log_cursor),
  webhook: serverOnly("webhook", tables.webhook),
  webhook_delivery: serverOnly("webhook_delivery", tables.webhook_delivery),
  // Contracts §119: the automation rules, their runs and the clocks of the wait rules. Carried by
  // the snapshot, never synced.
  automation_rule: serverOnly("automation_rule", tables.automation_rule),
  automation_run: serverOnly("automation_run", tables.automation_run),
  automation_timer: serverOnly("automation_timer", tables.automation_timer),
  // Contracts §121: the second factor of a password sign-in (TOTP, recovery codes, the half session,
  // passkeys). Carried by the snapshot, never synced; a restore keeps the live rows (§121.13).
  second_factor: serverOnly("second_factor", tables.second_factor),
  second_factor_setup: serverOnly("second_factor_setup", tables.second_factor_setup),
  recovery_code: serverOnly("recovery_code", tables.recovery_code),
  sign_in_challenge: serverOnly("sign_in_challenge", tables.sign_in_challenge),
  passkey: serverOnly("passkey", tables.passkey),
  webauthn_challenge: serverOnly("webauthn_challenge", tables.webauthn_challenge),
  telegram_link: serverOnly("telegram_link", tables.telegram_link),
  notify_pref: serverOnly("notify_pref", tables.notify_pref),
  // Contracts §179: the phones' push tokens, one row per device node; lives with the registering session.
  push_device: serverOnly("push_device", tables.push_device),
  server_secret: serverOnly("server_secret", tables.server_secret),
  node: serverOnly("node", tables.node),
  blobs: serverOnly("blobs", tables.blobs),
  ops: serverOnly("ops", tables.ops),
  epochs: serverOnly("epochs", tables.epochs),
  counters: serverOnly("counters", tables.counters),
  log_floor: serverOnly("log_floor", tables.log_floor),
  // Contracts §117.1: the durable history of the records, written in the acceptance transaction.
  change_log: serverOnly("change_log", tables.change_log),
  // Contracts §120: single sign-on (providers, linked identities, the authorization flows in flight).
  // Carried by the snapshot, never synced.
  sso_provider: serverOnly("sso_provider", tables.sso_provider),
  sso_identity: serverOnly("sso_identity", tables.sso_identity),
  sso_flow: serverOnly("sso_flow", tables.sso_flow),
} as const satisfies Record<string, TableSpec>;

export type EntityName = keyof typeof TABLES;

type NamesOfKind<K extends EntityKind> = {
  [N in EntityName]: (typeof TABLES)[N]["kind"] extends K ? N : never;
}[EntityName];

export type EditableEntityName = NamesOfKind<"editable">;
export type AppendOnlyEntityName = NamesOfKind<"append-only">;
export type ServerOnlyEntityName = NamesOfKind<"server-only">;
export type SyncedEntityName = EditableEntityName | AppendOnlyEntityName;

export const ENTITY_NAMES = Object.keys(TABLES) as EntityName[];
export const EDITABLE_ENTITIES = ENTITY_NAMES.filter(
  (n): n is EditableEntityName => TABLES[n].kind === "editable",
);
export const APPEND_ONLY_ENTITIES = ENTITY_NAMES.filter(
  (n): n is AppendOnlyEntityName => TABLES[n].kind === "append-only",
);
export const SERVER_ONLY_ENTITIES = ENTITY_NAMES.filter(
  (n): n is ServerOnlyEntityName => TABLES[n].kind === "server-only",
);
export const SYNCED_ENTITIES = ENTITY_NAMES.filter(
  (n): n is SyncedEntityName => TABLES[n].syncable,
);

export function isEntityName(value: unknown): value is EntityName {
  return typeof value === "string" && Object.hasOwn(TABLES, value);
}

export function isSyncedEntity(value: unknown): value is SyncedEntityName {
  return isEntityName(value) && TABLES[value].syncable;
}

export function specOf(entity: EntityName): TableSpec {
  return TABLES[entity];
}

/** One column of an entity table as the server's projection writer needs it. */
export interface ColumnInfo {
  name: string;
  /** `text(..., { mode: "json" })`: the projection stores `JSON.stringify(value)`. */
  json: boolean;
  notNull: boolean;
  hasDefault: boolean;
}

const columnsCache = new Map<EntityName, readonly ColumnInfo[]>();

/** Columns of `TABLES[entity].table` in declaration order, from Drizzle metadata. */
export function columnsOf(entity: EntityName): readonly ColumnInfo[] {
  let cached = columnsCache.get(entity);
  if (!cached) {
    cached = Object.values(getTableColumns(TABLES[entity].table)).map((c) => ({
      name: c.name,
      json: c.columnType === "SQLiteTextJson",
      notNull: c.notNull,
      hasDefault: c.hasDefault,
    }));
    columnsCache.set(entity, cached);
  }
  return cached;
}

/** A single-column foreign key: `column` of the entity must name an existing `entity.refColumn`. */
export interface ForeignKeyRef {
  readonly column: string;
  readonly entity: EntityName;
  readonly refColumn: string;
}

const foreignKeyCache = new Map<EntityName, readonly ForeignKeyRef[]>();

/**
 * Foreign keys of an entity from the Drizzle table metadata, in declaration order. The sync
 * authority checks them as an invariant (plan 5.2, "referential integrity"), so its in-memory
 * state never accepts what the SQLite projection (`foreign_keys=ON`) would refuse. Composite
 * keys are listed column by column (phase 1 declares none); a reference to a table outside
 * `TABLES` is skipped.
 */
export function foreignKeysOf(entity: EntityName): readonly ForeignKeyRef[] {
  const cached = foreignKeyCache.get(entity);
  if (cached) return cached;
  const refs: ForeignKeyRef[] = [];
  for (const fk of getTableConfig(TABLES[entity].table).foreignKeys) {
    const { columns, foreignTable, foreignColumns } = fk.reference();
    const target = getTableName(foreignTable);
    if (!isEntityName(target)) continue;
    columns.forEach((column, i) => {
      const refColumn = foreignColumns[i];
      if (refColumn) refs.push({ column: column.name, entity: target, refColumn: refColumn.name });
    });
  }
  foreignKeyCache.set(entity, refs);
  return refs;
}
