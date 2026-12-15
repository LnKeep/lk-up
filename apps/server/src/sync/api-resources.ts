// The resource table of the REST API v1 (contracts §115.7): one row per path — the entity it reads
// and writes, its verbs, the keys a body may name and the part the server fills. The router
// (`api-v1.ts`), the reader (`api-read.ts`), the writer and the OpenAPI builder read this table and
// nothing else, so a resource is added or narrowed here only. Body schemas are made from these key
// lists: `z.object(<the listed keys of the entity's Insert / Update schema's .shape>).strict()`.
//
// Never writable in v1 (a key outside the lists is refused): `id`, `created_at`, `updated_at`,
// `_extra`, `number`, `deleted_*`, every blob sha, `checklist_snapshot`, `procedure_id`,
// `template_id`, `source_*`, the request triage fields, PO `status`, `auto`, `sent_at` and the
// invoice; `org`, `site`, `person` and `membership` are never written through the API.

import { type EntityName, TABLES } from "@lkup/schema";

/** What a resource accepts besides list and get: a create, a patch, the work order's status route. */
export type ApiVerb = "create" | "patch" | "status";

/** The keys a body may name; `required` is the `*` of the table (a subset of `fields`). */
export interface ApiBodyKeys {
  readonly fields: readonly string[];
  readonly required: readonly string[];
}

/** The lines of a purchase order, created with it and listed under `lines`. */
export interface ApiLines {
  readonly entity: EntityName;
  /** The line's column naming its order. */
  readonly parent: string;
  /** 1–`max` lines in a create. */
  readonly max: number;
  readonly fields: readonly string[];
  readonly required: readonly string[];
}

export interface ApiResource {
  /** The path under `/api/v1`. */
  readonly path: string;
  readonly entity: EntityName;
  /** The name of the record in `components.schemas` (`<Name>Create` / `<Name>Patch` beside it). */
  readonly schemaName: string;
  readonly verbs: readonly ApiVerb[];
  readonly create?: ApiBodyKeys;
  /** A patch may name these keys, all optional; `null` clears a nullable one. */
  readonly patch?: { readonly fields: readonly string[] };
  /** The field the authority numbers on the first accepted create (`number`, `code`). */
  readonly numbered?: "number" | "code";
  /** Parts and vendors: rows with a null site belong to the whole organization. */
  readonly orgWide?: boolean;
  readonly lines?: ApiLines;
  /** What the server adds to a create (said in the OpenAPI description). */
  readonly fills?: string;
  /**
   * Contracts §123.5: columns of the entity's table a list may filter by (`?status=open,on_hold`: «any
   * of» up to 20 values, each checked by `filterValueSchema`). A parameter not listed here is
   * `400 invalid_query`.
   */
  readonly filters?: readonly string[];
  /** Contracts §123.5: the text columns `?q=` looks in (case-insensitive «contains»); absent = no `q`. */
  readonly search?: readonly string[];
  /**
   * Contracts §123.5, §122.7: the rows are money all through (labour, other costs). They are listed and
   * read only at the sites where `seesCosts` holds for the person, on top of the read predicate.
   */
  readonly money?: boolean;
}

const WORK_ORDER_CREATE = [
  "site_id",
  "title",
  "description",
  "type",
  "priority",
  "asset_id",
  "due_at",
  "assignee_id",
  "helper_ids",
  "category_id",
  "team_id",
  "estimate_min",
  "required_skill_ids",
  "require_scan",
  "external_ref",
] as const;

const ASSET_CREATE = [
  "site_id",
  "name",
  "code",
  "kind",
  "location_id",
  "parent_id",
  "manufacturer",
  "model",
  "serial",
  "status",
  "criticality",
  "category_id",
  "vendor_id",
  "warranty_until",
  "service_contract",
  "purchase_date",
  "purchase_cost",
  "expected_life_months",
] as const;

const PART_CREATE = [
  "site_id",
  "name",
  "code",
  "description",
  "manufacturer",
  "manufacturer_part_no",
  "unit",
  "unit_cost",
  "min_qty",
  "max_qty",
  "bin",
  "category_id",
  "vendor_id",
] as const;

const VENDOR_CREATE = ["site_id", "name", "contact", "phone", "email", "website", "note"] as const;

const withoutSite = (keys: readonly string[]): readonly string[] =>
  keys.filter((k) => k !== "site_id");

export const API_RESOURCES: readonly ApiResource[] = [
  {
    path: "work-orders",
    entity: "work_order",
    schemaName: "WorkOrder",
    verbs: ["create", "patch", "status"],
    filters: ["status", "priority", "type", "asset_id", "assignee_id", "category_id", "team_id"],
    search: ["number", "title", "external_ref"],
    create: { fields: WORK_ORDER_CREATE, required: ["site_id", "title"] },
    patch: {
      fields: [
        ...withoutSite(WORK_ORDER_CREATE),
        "cause",
        "action",
        "problem_code_id",
        "cause_code_id",
        "action_code_id",
        "rca",
      ],
    },
    numbered: "number",
    fills: "`number` (WO-12); created `open`; the status changes only through `POST /:id/status`.",
  },
  {
    path: "requests",
    entity: "request",
    schemaName: "Request",
    verbs: ["create", "patch"],
    filters: ["status", "priority", "asset_id", "location_id", "category_id", "reporter_id"],
    search: ["number", "title"],
    create: {
      fields: [
        "site_id",
        "title",
        "description",
        "priority",
        "asset_id",
        "location_id",
        "category_id",
        "reporter_id",
        "reporter_name",
        "reporter_contact",
      ],
      required: ["site_id", "title"],
    },
    patch: {
      fields: ["title", "description", "priority", "asset_id", "location_id", "category_id"],
    },
    numbered: "number",
    fills:
      "`number` (REQ-12); created `new`; `reporter_id` is the token's person when neither `reporter_id` nor `reporter_name` is sent.",
  },
  {
    path: "assets",
    entity: "asset",
    schemaName: "Asset",
    verbs: ["create", "patch"],
    filters: ["status", "criticality", "kind", "location_id", "parent_id", "category_id"],
    search: ["code", "name", "serial", "manufacturer", "model"],
    create: { fields: ASSET_CREATE, required: ["site_id", "name"] },
    patch: { fields: withoutSite(ASSET_CREATE) },
    numbered: "code",
    fills: "`code` absent or null is numbered by the server (A-0042).",
  },
  {
    path: "locations",
    entity: "location",
    schemaName: "Location",
    verbs: ["create", "patch"],
    filters: ["parent_id"],
    search: ["code", "name"],
    create: { fields: ["site_id", "name", "code", "parent_id"], required: ["site_id", "name"] },
    patch: { fields: ["name", "code", "parent_id"] },
  },
  {
    path: "parts",
    entity: "part",
    schemaName: "Part",
    verbs: ["create", "patch"],
    filters: ["category_id", "vendor_id"],
    search: ["code", "name", "manufacturer", "manufacturer_part_no"],
    create: { fields: PART_CREATE, required: ["site_id", "name"] },
    patch: { fields: withoutSite(PART_CREATE) },
    numbered: "code",
    orgWide: true,
    fills:
      "`site_id: null` is an organization-wide part; `code` absent or null is numbered (P-0042).",
  },
  {
    path: "stock-movements",
    entity: "inventory_movement",
    schemaName: "StockMovement",
    verbs: ["create"],
    filters: ["part_id", "storeroom_id", "work_order_id", "reason"],
    create: {
      fields: [
        "part_id",
        "storeroom_id",
        "delta",
        "reason",
        "work_order_id",
        "note",
        "unit_cost_at",
        "site_id",
      ],
      required: ["part_id", "storeroom_id", "delta", "reason"],
    },
    fills:
      "`site_id` is the storeroom's when absent; `by` and `at` are the token's person and now.",
  },
  {
    path: "meters",
    entity: "meter",
    schemaName: "Meter",
    verbs: ["create", "patch"],
    filters: ["asset_id"],
    search: ["name"],
    create: {
      fields: ["site_id", "asset_id", "name", "unit", "kind", "note"],
      required: ["site_id", "asset_id", "name", "unit"],
    },
    patch: { fields: ["name", "unit", "note"] },
  },
  {
    path: "meter-readings",
    entity: "meter_reading",
    schemaName: "MeterReading",
    verbs: ["create"],
    filters: ["meter_id", "work_order_id"],
    create: {
      fields: ["meter_id", "value", "read_at", "work_order_id", "note", "reset", "site_id"],
      required: ["meter_id", "value"],
    },
    fills:
      "`site_id` is the meter's; `read_at` is now when absent; `by` and `at` are the token's person and now.",
  },
  {
    path: "downtime-events",
    entity: "downtime_event",
    schemaName: "DowntimeEvent",
    verbs: ["create", "patch"],
    filters: ["asset_id", "work_order_id"],
    create: {
      fields: [
        "site_id",
        "asset_id",
        "started_at",
        "ended_at",
        "reason",
        "reason_def_id",
        "note",
        "work_order_id",
        "request_id",
        "reported_by",
      ],
      required: ["site_id", "asset_id", "started_at"],
    },
    patch: { fields: ["ended_at", "reason", "reason_def_id", "note", "work_order_id"] },
  },
  {
    path: "vendors",
    entity: "vendor",
    schemaName: "Vendor",
    verbs: ["create", "patch"],
    search: ["name"],
    create: { fields: VENDOR_CREATE, required: ["name"] },
    patch: { fields: withoutSite(VENDOR_CREATE) },
    orgWide: true,
    fills: "`site_id` null or absent is an organization-wide vendor.",
  },
  {
    path: "purchase-orders",
    entity: "purchase_order",
    schemaName: "PurchaseOrder",
    verbs: ["create"],
    filters: ["status", "vendor_id"],
    search: ["number"],
    create: {
      fields: ["site_id", "vendor_id", "expected_on", "note", "lines"],
      required: ["site_id", "vendor_id", "lines"],
    },
    numbered: "number",
    lines: {
      entity: "purchase_order_line",
      parent: "purchase_order_id",
      max: 100,
      fields: ["part_id", "storeroom_id", "qty", "unit_price", "vendor_part_no", "note"],
      required: ["part_id", "storeroom_id", "qty"],
    },
    fills:
      "A draft: `status: draft`, `number` (PO-12); each line gets the order's `site_id` and id.",
  },
  // Contracts §123.5: the costs of a work order, for an ERP. Append-only, site-scoped, read with their work
  // order, listed with retracts and retracted rows like movements; money all through (`money`).
  {
    path: "labor-entries",
    entity: "labor_entry",
    schemaName: "LaborEntry",
    verbs: [],
    filters: ["work_order_id", "person_id"],
    money: true,
  },
  {
    path: "additional-costs",
    entity: "additional_cost",
    schemaName: "AdditionalCost",
    verbs: [],
    filters: ["work_order_id"],
    search: ["label"],
    money: true,
  },
  { path: "pm-schedules", entity: "pm_schedule", schemaName: "PmSchedule", verbs: [] },
  { path: "people", entity: "person", schemaName: "Person", verbs: [], search: ["name"] },
  { path: "sites", entity: "site", schemaName: "Site", verbs: [] },
  { path: "storerooms", entity: "storeroom", schemaName: "Storeroom", verbs: [] },
  { path: "categories", entity: "category", schemaName: "Category", verbs: [] },
];

export function resourceByPath(path: string): ApiResource | undefined {
  return API_RESOURCES.find((r) => r.path === path);
}

/** The column holding the site id (`"id"` for `site` itself); null for people and categories. */
export function siteColumnOf(resource: ApiResource): string | null {
  return TABLES[resource.entity].siteColumn;
}

/** Append-only resources (movements, readings) list every row, retracts and retracted ones too. */
export function isAppendOnly(resource: ApiResource): boolean {
  return TABLES[resource.entity].kind === "append-only";
}
