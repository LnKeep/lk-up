import { index, integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { category } from "./categories.ts";
import { appendOnlyColumns, editableColumns, id } from "./common.ts";
import { asset, site } from "./core.ts";
import type { CustomValue } from "./custom-fields.ts";
import { failure_code } from "./failure-codes.ts";
import { hold_reason_def } from "./hold-reasons.ts";
import { person } from "./people.ts";
import { procedure } from "./procedures.ts";
import { purchase_order_line } from "./purchasing.ts";
import { team } from "./teams.ts";

export const WO_STATUSES = ["open", "in_progress", "on_hold", "done", "closed"] as const;
export const WO_TYPES = ["corrective", "preventive", "inspection", "other"] as const;
export const HOLD_REASONS = [
  "waiting_parts",
  "waiting_vendor",
  "waiting_approval",
  "waiting_access",
  "other",
] as const;
/**
 * What an `approval` row says (contracts §78.2): someone asks, a manager or an admin at the work
 * order's site decides.
 */
export const APPROVAL_DECISIONS = ["requested", "approved", "rejected"] as const;
/** Longest note of an approval (contracts §78.2; required on a rejection). */
export const APPROVAL_NOTE_MAX = 500;

export const PRIORITIES = ["low", "medium", "high", "critical"] as const;
/**
 * Why stock moved. `transfer` (contracts §100.4): one half of a move between two storerooms — the
 * out half (−q) and the in half (+q) share a `transfer_id` and are written in one `writeMany`.
 * `count` (contracts §104.5): the difference a closed count session found for one part in its
 * storeroom; names the session in `count_id`.
 */
export const MOVEMENT_REASONS = [
  "consumption",
  "receipt",
  "adjustment",
  "return",
  "transfer",
  "count",
] as const;
/**
 * When a work order needs a scan of its machine's label (contracts §89, migration
 * `0037_scan_confirm`): never, before Start, before Done, or both. Soft: the UI asks for the scan,
 * the authority refuses nothing, and a missing scan stays visible («Done without scan»).
 */
export const REQUIRE_SCAN = ["none", "start", "close", "both"] as const;

/** Entities that carry comments and attachments (phase 1, plus requests in 2a, contracts §22). */
export const COMMENTABLE_ENTITIES = ["asset", "location", "work_order", "request"] as const;

/**
 * Contracts §166.1: what a `comment` row says besides its words. A comment of kind `seen` is a
 * mechanic's «Seen» on an operator's remark (the body is the word «Seen»); `fixed` is the quick fix
 * that closed it (the body is the mechanic's line, else «Voice note», else «Fixed»); a plain comment
 * has no kind. Contracts §171.4: `washdown` is the operator's «Washdown done» on a **machine** (the
 * body is those words): the moment a check may be asked after, never an answer to a remark.
 */
export const COMMENT_KINDS = ["seen", "fixed", "washdown"] as const;

/**
 * Entities that carry attachments: the commentable ones, plus a person's certification (contracts
 * §87.1: the certificate's scan; no comments on it) and a vendor's document (contracts §101.6: the
 * certificate of insurance itself) and a purchase order (contracts §103.7: the invoice, a quote).
 * The `entity` column has no CHECK constraint, so a new value needs no migration.
 */
export const ATTACHABLE_ENTITIES = [
  ...COMMENTABLE_ENTITIES,
  "person_certification",
  "vendor_document",
  "purchase_order",
] as const;

/**
 * Snapshot of the checklist as executed (plan 3.3 item 6). A generated PM work order carries the
 * schedule's `Checklist` (`{ version, items }`, contracts §24) or its procedure's with
 * `procedure_id` and `procedure_title` (`ChecklistCopy`, contracts §53); the column stays
 * free-form JSON.
 */
export type ChecklistSnapshot = Record<string, unknown>;

/**
 * The five whys of a corrective work order (contracts §55): up to five answers to "Why?" and the
 * root cause they end at.
 */
export interface Rca {
  whys: string[];
  root_cause?: string;
}

/** Longest `work_order.external_ref`: an id in another CMMS (contracts §82). */
export const EXTERNAL_REF_MAX = 100;
/** Longest `work_order.import_file` (contracts §82.2). */
export const IMPORT_FILE_MAX = 200;

/** Longest work order template name (contracts §77.1). */
export const WO_TEMPLATE_NAME_MAX = 80;

/** Most custom values a work order template carries (one per work-order field definition). */
export const WO_TEMPLATE_CUSTOM_VALUES_MAX = 100;

/**
 * A work order template (plan 6.1 П1; contracts §77, migration `0026_wo_templates`): the defaults a
 * new work order is filled with — title, description, type, priority, category, procedure,
 * estimate, team, asset and custom values. Reference data under §68.3: `site_id` null = the whole
 * organization. Read like a procedure (§53) — a viewer or technician and up at the template's
 * site, an org-wide one everywhere; operators never. Written by a manager at the site, an org-wide
 * one by a manager of any site. `name` is unique among the live templates of one scope, any case
 * (`template_name_taken`); an org-wide template names only org-wide things and no asset, a site's
 * one things of its site or org-wide ones (`template_out_of_scope`). Nothing links a work order to
 * its template but `work_order.template_id`: editing a template never changes work orders made
 * from it. Every default is nullable (null = the form keeps its own default). `custom_values` maps
 * a work-order custom field's key to its value; the form fills only the keys of live definitions
 * whose value fits the kind.
 */
export const work_order_template = sqliteTable(
  "work_order_template",
  {
    id: id(),
    site_id: text("site_id").references(() => site.id),
    name: text("name").notNull(),
    title: text("title"),
    description: text("description"),
    type: text("type", { enum: WO_TYPES }),
    priority: text("priority", { enum: PRIORITIES }),
    category_id: text("category_id").references(() => category.id),
    procedure_id: text("procedure_id").references(() => procedure.id),
    estimate_min: integer("estimate_min"),
    team_id: text("team_id").references(() => team.id),
    asset_id: text("asset_id").references(() => asset.id),
    custom_values: text("custom_values", { mode: "json" }).$type<Record<string, CustomValue>>(),
    /**
     * The label scan a work order made from it asks for (contracts §96.4, §89; migration
     * `0042_tails`); null = the form's default (none).
     */
    require_scan: text("require_scan", { enum: REQUIRE_SCAN }),
    ...editableColumns(),
  },
  (t) => [index("work_order_template_site_idx").on(t.site_id)],
);

export const work_order = sqliteTable(
  "work_order",
  {
    id: id(),
    /** `WO-1042`; null until the authority numbers it (plan 5.2). */
    number: text("number"),
    type: text("type", { enum: WO_TYPES }).notNull().default("corrective"),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    asset_id: text("asset_id").references(() => asset.id),
    title: text("title").notNull(),
    description: text("description"),
    status: text("status", { enum: WO_STATUSES }).notNull().default("open"),
    hold_reason: text("hold_reason", { enum: HOLD_REASONS }),
    priority: text("priority", { enum: PRIORITIES }).notNull().default("medium"),
    due_at: integer("due_at"),
    assignee_id: text("assignee_id").references(() => person.id),
    /**
     * People helping the assignee (contracts §40): person ids, never the assignee's (the
     * authority's `helper_is_assignee`). One LWW field: two offline edits of the list conflict as a
     * whole. A helper moves the status, writes cause and action and answers the checklist like the
     * assignee, and reads the work order (migration `0014_labor_cost`).
     */
    helper_ids: text("helper_ids", { mode: "json" }).$type<string[]>(),
    /** Request that produced this work order (contracts §22); nullable, deliberately no FK. */
    source_request_id: text("source_request_id"),
    /** PM schedule that generated this work order (contracts §24); nullable, deliberately no FK. */
    source_pm_id: text("source_pm_id"),
    /**
     * The work order this one was created from (contracts §38: the out-of-limits corrective of a
     * PM work order); nullable, deliberately no FK (migration `0013_checklist_meters`).
     */
    source_work_order_id: text("source_work_order_id"),
    cause: text("cause"),
    action: text("action"),
    closed_at: integer("closed_at"),
    closed_by: text("closed_by"),
    checklist_snapshot: text("checklist_snapshot", { mode: "json" }).$type<ChecklistSnapshot>(),
    /**
     * The procedure whose copy `checklist_snapshot` holds (contracts §53); the copy stays when the
     * procedure is edited or deleted (migration `0017_procedures`).
     */
    procedure_id: text("procedure_id").references(() => procedure.id),
    /** A work-order category (contracts §28), org-wide. */
    category_id: text("category_id").references(() => category.id),
    /**
     * Failure codes (contracts §55, migration `0019_failure_codes`): what went wrong, why and what
     * was done — each a `failure_code` of the column's kind (the authority's `failure_code_kind`).
     * The free-text `cause` and `action` stay beside them: a code and a note.
     */
    problem_code_id: text("problem_code_id").references(() => failure_code.id),
    cause_code_id: text("cause_code_id").references(() => failure_code.id),
    action_code_id: text("action_code_id").references(() => failure_code.id),
    /** The five whys and the root cause (contracts §55); null while nobody wrote one. */
    rca: text("rca", { mode: "json" }).$type<Rca>(),
    /**
     * How long the work should take, in minutes (contracts §64, migration `0022_work_timers`):
     * 1–10080, null = no estimate; a generated work order copies its schedule's.
     */
    estimate_min: integer("estimate_min"),
    /**
     * The team the work order is assigned to (contracts §69.2, migration `0024_teams`), beside the
     * assignee (both may be set: «Team Mechanics, Tom»): a live team of the whole organization or
     * of the work order's site (the authority's `team_out_of_scope`). Never touches `helper_ids`.
     */
    team_id: text("team_id").references(() => team.id),
    /**
     * The template the work order was made from (contracts §77.2, migration `0026_wo_templates`),
     * for reports: set on create, never changed after (the authority's `template_fixed`). A create
     * may name a template deleted meanwhile (an offline phone); nothing else follows the template.
     */
    template_id: text("template_id").references(() => work_order_template.id),
    /**
     * A configurable hold reason (contracts §78.5, migration `0030_approvals`): set only with
     * `status = on_hold` and `hold_reason = other` (`hold_reason_def_needs_other`), a def of the
     * work order's site or an org-wide one (`hold_reason_out_of_scope`). Leaving `on_hold` clears
     * it; a phone that does not know the column shows «Other».
     */
    hold_reason_def_id: text("hold_reason_def_id").references(() => hold_reason_def.id),
    /**
     * The work order's id in the CMMS it was imported from (contracts §82, migration
     * `0032_wo_import`): set by the work order import, null for every other work order. Unique
     * among the live work orders of a site, trimmed, any case (the authority's
     * `external_ref_taken`); the key a second import of the same file updates by. Only with it may
     * a create carry `done` / `closed` (`import_status_needs_ref`): imported history.
     */
    external_ref: text("external_ref"),
    /**
     * Contracts §166.1 (migration `0075_quick_fix`): a quick fix — a finished work order the
     * mechanic records in one tap on a remark: born `done`, with one labour entry, closing the remark
     * (`status: "done"` at the create; the authority lets it past `import_status_needs_ref`). Set once
     * at the create, never by an update; `type` stays `corrective`, `external_ref` stays the import's.
     */
    quick_fix: integer("quick_fix", { mode: "boolean" }).notNull().default(false),
    /**
     * When the work was reported in the old CMMS (contracts §82.2), unix ms; null for every
     * other work order. Reports read `reported_at ?? created_at` as the reported time.
     */
    reported_at: integer("reported_at"),
    /** The name of the file the work order was imported from (contracts §82.2, the card's line). */
    import_file: text("import_file"),
    /**
     * Contracts §87.1 (migration `0036_certifications`): the skills the work needs (skill ids, ≤ 20,
     * each once), written by whoever edits the work order (outside `OPERATOR_WO_FIELDS`); a
     * generated work order copies its schedule's. Null or empty = none. Assigning someone without a
     * valid certification only warns — never refused (an offline assignment must never bounce).
     */
    required_skill_ids: text("required_skill_ids", { mode: "json" }).$type<string[]>(),
    /**
     * The scan of the machine's label this work order asks for (contracts §89.1, migration
     * `0037_scan_confirm`): `start` (before Start), `close` (before Done), `both`, or `none`. A
     * generated work order copies its schedule's; set by managers and up (the matrix).
     */
    require_scan: text("require_scan", { enum: REQUIRE_SCAN }).notNull().default("none"),
    ...editableColumns(),
  },
  (t) => [
    uniqueIndex("work_order_number_uq").on(t.number),
    index("work_order_site_idx").on(t.site_id),
    index("work_order_asset_idx").on(t.asset_id),
    index("work_order_assignee_idx").on(t.assignee_id),
    index("work_order_status_idx").on(t.site_id, t.status),
    index("work_order_source_pm_idx").on(t.source_pm_id),
    index("work_order_category_idx").on(t.category_id),
    index("work_order_team_idx").on(t.team_id),
    index("work_order_template_idx").on(t.template_id),
    index("work_order_hold_reason_def_idx").on(t.hold_reason_def_id),
    index("work_order_external_ref_idx").on(t.site_id, t.external_ref),
  ],
);

/** Append-only status history (plan 3.3 item 3). Authority rejects transitions not from current. */
export const wo_status_transition = sqliteTable(
  "wo_status_transition",
  {
    id: id(),
    work_order_id: text("work_order_id")
      .notNull()
      .references(() => work_order.id),
    from_status: text("from_status", { enum: WO_STATUSES }).notNull(),
    to_status: text("to_status", { enum: WO_STATUSES }).notNull(),
    reason: text("reason"),
    /**
     * Contracts §112: the hold reason of the plant's own a hold names (`to_status = on_hold`,
     * `reason = other`), written with `work_order.hold_reason_def_id` in the same `writeMany`; kept
     * when the work order leaves the hold (which clears its own). Null before migration 0056.
     */
    reason_def_id: text("reason_def_id").references(() => hold_reason_def.id),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("wo_status_transition_wo_idx").on(t.work_order_id, t.at),
    index("wo_status_transition_reason_def_idx").on(t.reason_def_id),
  ],
);

/**
 * An approval of a work order (plan 6.1 П2; contracts §78.2, migration `0030_approvals`),
 * append-only like the status history: `requested` by whoever may move the work order's status,
 * `approved` / `rejected` by a manager or an admin at its site. `amount` is the expected cost the
 * person saw (`expectedCost`; required on `approved`), `note` a sentence (≤ 500; required on
 * `rejected`). `site_id` is the work order's, denormalised for the read predicate; read with the
 * work order. The latest live decision (`approved` / `rejected`) is the one that counts; a work
 * order that is `done` or `closed` takes no more (`approval_too_late`).
 */
export const approval = sqliteTable(
  "approval",
  {
    id: id(),
    work_order_id: text("work_order_id")
      .notNull()
      .references(() => work_order.id),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    decision: text("decision", { enum: APPROVAL_DECISIONS }).notNull(),
    amount: real("amount"),
    note: text("note"),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("approval_wo_idx").on(t.work_order_id, t.at),
    index("approval_site_idx").on(t.site_id),
  ],
);

/**
 * What a work order link says (contracts §97.1), read from `from_id` to `to_id`: `from` is a
 * duplicate of `to` (`duplicate_of`), `from` is the parent of `to` (`parent_of`), or the two are
 * related (`related`, either way round).
 */
export const WO_LINK_KINDS = ["duplicate_of", "parent_of", "related"] as const;

/**
 * A link between two work orders (plan 6.1 П2; contracts §97.1, migration `0043_wo_links`),
 * append-only like the approvals: Link… appends a row, Unlink retracts it (its author or a
 * manager). `site_id` is the `from` work order's, denormalised; a link is read only by someone who
 * reads both work orders (`permissions.ts`). The authority keeps one live link per (from, to,
 * kind) — a `related` pair either way round — never a link to itself, no cycle of `parent_of` or
 * of `duplicate_of`, at most one parent per child and one original per duplicate, and a
 * `duplicate_of` within one site (`wo-links.ts` of @lkup/sync). The follow-up of §45
 * (`work_order.source_work_order_id`) is shown as `related` without a row.
 */
export const wo_link = sqliteTable(
  "wo_link",
  {
    id: id(),
    from_id: text("from_id")
      .notNull()
      .references(() => work_order.id),
    to_id: text("to_id")
      .notNull()
      .references(() => work_order.id),
    kind: text("kind", { enum: WO_LINK_KINDS }).notNull(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("wo_link_from_idx").on(t.from_id),
    index("wo_link_to_idx").on(t.to_id),
    index("wo_link_site_idx").on(t.site_id),
  ],
);

/** Append-only comments on any commentable entity. Visibility follows the parent row. */
export const comment = sqliteTable(
  "comment",
  {
    id: id(),
    entity: text("entity", { enum: COMMENTABLE_ENTITIES }).notNull(),
    entity_id: text("entity_id").notNull(),
    body: text("body").notNull(),
    /** Contracts §166.1: `seen` on a remark (the mechanic saw it); absent on every plain comment. */
    kind: text("kind", { enum: COMMENT_KINDS }),
    /**
     * Contracts §166.1: the author's own name when the comment was written, set with a `kind`. A
     * display snapshot like a remark's `reporter_name` (the operator who reads «Seen by Tom» holds
     * no person row of Tom's, §68.2); shown as the person's name, else this, and never checked.
     */
    by_name: text("by_name"),
    ...appendOnlyColumns(),
  },
  (t) => [index("comment_entity_idx").on(t.entity, t.entity_id, t.at)],
);

/**
 * Append-only stock facts (plan 3.3 items 10, 17; 5.2). Stock = SUM(delta); negative allowed
 * and highlighted. `part_id` / `storeroom_id` reference phase 2 tables, so no FK yet;
 * `site_id` is denormalised so the read predicate needs no join.
 */
export const inventory_movement = sqliteTable(
  "inventory_movement",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    part_id: text("part_id").notNull(),
    storeroom_id: text("storeroom_id").notNull(),
    delta: real("delta").notNull(),
    reason: text("reason", { enum: MOVEMENT_REASONS }).notNull(),
    work_order_id: text("work_order_id").references(() => work_order.id),
    note: text("note"),
    /** Unit cost at the time of the movement; catalogue changes never rewrite history. */
    unit_cost_at: real("unit_cost_at"),
    /**
     * Contracts §100.4: the transfer this row is a half of (a ULID both halves share); set on a
     * `transfer` row only.
     */
    transfer_id: text("transfer_id"),
    /**
     * Contracts §103.6: the purchase order line a receipt is for (a `receipt` row only); what a
     * line received is Σ of the live receipts naming it.
     */
    po_line_id: text("po_line_id").references(() => purchase_order_line.id),
    /** Contracts §103.6: the person saw «more than ordered» and confirmed it (with `po_line_id`). */
    over_receipt: integer("over_receipt", { mode: "boolean" }),
    /**
     * Contracts §104.5: the count session whose close wrote this row; set on a `count` row only.
     * No SQL key (an `ALTER TABLE ADD`): the authority checks it through `EXTRA_FOREIGN_KEYS`.
     */
    count_id: text("count_id"),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("inventory_movement_part_idx").on(t.part_id, t.storeroom_id, t.at),
    index("inventory_movement_wo_idx").on(t.work_order_id),
    index("inventory_movement_site_idx").on(t.site_id),
  ],
);
