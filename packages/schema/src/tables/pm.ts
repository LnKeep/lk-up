import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { appendOnlyColumns, editableColumns, id } from "./common.ts";
import { asset, site } from "./core.ts";
import { meter } from "./meters.ts";
import { person } from "./people.ts";
import { procedure } from "./procedures.ts";
import { team } from "./teams.ts";
import { PRIORITIES, REQUIRE_SCAN, work_order } from "./work.ts";

/** How a PM schedule counts its interval (contracts §24). */
export const PM_INTERVAL_UNITS = ["day", "week", "month", "year"] as const;

/**
 * Fixed: a calendar — the due dates follow `start_at` by the interval whether the work was done or
 * not. Floating: the next due date is the interval after the day the last work order was done.
 */
export const PM_MODES = ["fixed", "floating"] as const;

/**
 * What a schedule's `mode` may hold: the two calendar modes, or `meter` (contracts §54) — due when
 * a counter meter of the asset reaches `meter_due − meter_lead`; the calendar fields stay filled
 * (NOT NULL) and are ignored.
 */
export const PM_SCHEDULE_MODES = [...PM_MODES, "meter"] as const;

/**
 * Checklist item kinds (plan 3.3 item 6; contracts §24, §38, §53): a verdict, a short text, a
 * number with a unit and limits (2b), a photo (2b), a section heading (never answered, never
 * required) and a signature (a drawing on the screen and the signer's typed name, §53).
 */
export const CHECKLIST_ITEM_KINDS = [
  "pass_fail",
  "text",
  "number",
  "photo",
  "section",
  "signature",
] as const;

/**
 * What a signature means (contracts §108.4, 21 CFR 11.50): «Performed by», «Reviewed by»,
 * «Approved by», «Verified by». A signature item without one means `performed`.
 */
export const SIGNATURE_MEANINGS = ["performed", "reviewed", "approved", "verified"] as const;
export type SignatureMeaning = (typeof SIGNATURE_MEANINGS)[number];

/** A signature item's meaning (contracts §108.4): its own when valid, else `performed`. */
export function signatureMeaningOf(
  item: { meaning?: unknown } | null | undefined,
): SignatureMeaning {
  const m = item?.meaning;
  return typeof m === "string" && (SIGNATURE_MEANINGS as readonly string[]).includes(m)
    ? (m as SignatureMeaning)
    : "performed";
}

/** The verdicts a conditional item waits for (contracts §53). */
export const SHOW_IF_ANSWERS = ["pass", "fail"] as const;

/**
 * A conditional item (contracts §53): shown only while the named earlier pass/fail item's newest
 * live answer is this verdict (no answer = hidden).
 */
export interface ChecklistShowIf {
  item: string;
  answer: (typeof SHOW_IF_ANSWERS)[number];
}

/** Longest unit of a number item or a meter (`°C`, `bar`, `cycles`). */
export const UNIT_MAX = 20;

export const PM_INTERVAL_MAX = 365;
export const PM_LEAD_DAYS_MAX = 60;
export const PM_LEAD_DAYS_DEFAULT = 3;
export const CHECKLIST_ITEMS_MAX = 50;
/** Most schedules one calendar schedule absorbs (contracts §98). */
export const PM_ABSORBS_MAX = 20;

export interface ChecklistItem {
  /** Stable within the checklist: answers (`checklist_result.item_id`) point at it. */
  id: string;
  label: string;
  kind: (typeof CHECKLIST_ITEM_KINDS)[number];
  /** Done is refused while a required item has no live answer (contracts §38). */
  required?: boolean;
  /** `number` items: the unit shown beside the input (`°C`, `bar`). */
  unit?: string;
  /** `number` items: a value below `min` or above `max` is out of limits (either may be absent). */
  min?: number;
  max?: number;
  /**
   * `pass_fail` items: a Fail answer makes the server create a corrective work order, as an
   * out-of-limits reading does (contracts §48). Absent = off (decision 6 of part VIII).
   */
  fail_creates_wo?: boolean;
  /** Any item but a section: shown only after this verdict on an earlier pass/fail item (§53). */
  show_if?: ChecklistShowIf;
  /** `signature` items only (contracts §108.4): what signing it means; absent = `performed`. */
  meaning?: SignatureMeaning;
}

/**
 * A checklist as a schedule holds it and as a generated work order keeps it
 * (`work_order.checklist_snapshot`, plan 3.3 item 6): `version` goes up with every edit, so an
 * executed work order says which version it followed.
 */
export interface Checklist {
  version: number;
  items: ChecklistItem[];
}

/**
 * A work order's copy of a checklist (`work_order.checklist_snapshot`, contracts §53): the items
 * and the version, plus — when it came from a procedure — the procedure's id and title, so the
 * copy survives the procedure's edit or delete.
 */
export interface ChecklistCopy extends Checklist {
  procedure_id?: string;
  procedure_title?: string;
}

/**
 * A preventive maintenance schedule (plan 3.3 items 6–7, 4.2; contracts §24). The server's
 * generator commits the work orders; `next_due_at` and `last_work_order_id` are its bookkeeping
 * (a manager may still move `next_due_at` to postpone). `next_due_at` null = not generated yet:
 * the first due date is `start_at`.
 */
export const pm_schedule = sqliteTable(
  "pm_schedule",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    asset_id: text("asset_id").references(() => asset.id),
    title: text("title").notNull(),
    description: text("description"),
    priority: text("priority", { enum: PRIORITIES }).notNull().default("medium"),
    assignee_id: text("assignee_id").references(() => person.id),
    interval_count: integer("interval_count").notNull(),
    interval_unit: text("interval_unit", { enum: PM_INTERVAL_UNITS }).notNull(),
    mode: text("mode", { enum: PM_SCHEDULE_MODES }).notNull().default("fixed"),
    /** The first due date (unix ms); fixed schedules keep its day and time of day. */
    start_at: integer("start_at").notNull(),
    /** The work order appears this many days before it is due. */
    lead_days: integer("lead_days").notNull().default(PM_LEAD_DAYS_DEFAULT),
    checklist: text("checklist", { mode: "json" }).$type<Checklist>(),
    /**
     * A procedure from the library (contracts §53): each generation copies its current checklist;
     * the schedule's own `checklist` is the fallback while the procedure is deleted or inactive
     * (migration `0017_procedures`).
     */
    procedure_id: text("procedure_id").references(() => procedure.id),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    next_due_at: integer("next_due_at"),
    last_work_order_id: text("last_work_order_id").references(() => work_order.id),
    /** `mode: "meter"` (contracts §54, migration `0018_pm_meter`): the counter meter it follows. */
    meter_id: text("meter_id").references(() => meter.id),
    /** "Every 250 h": the interval in the meter's unit (> 0). */
    meter_interval: real("meter_interval"),
    /**
     * The meter value the next work order answers — the manager's "First due at", then the
     * generator's bookkeeping (like `next_due_at`); null = the total + the interval, written by
     * the generator at its first run.
     */
    meter_due: real("meter_due"),
    /** The work order appears this much of the meter's unit before `meter_due` (≥ 0). */
    meter_lead: real("meter_lead").notNull().default(0),
    /** Minutes the work should take (contracts §64): 1–10080, copied to each generated work order. */
    estimate_min: integer("estimate_min"),
    /**
     * A round (contracts §62, migration `0022_work_order_assets`): extra assets, in order, beside
     * `asset_id` (the main one). The schedule then generates **one** work order for all of them,
     * its `work_order_asset` rows in the same batch. Null or empty = a single-asset schedule.
     */
    asset_ids: text("asset_ids", { mode: "json" }).$type<string[]>(),
    /**
     * The team each generated work order gets (contracts §69.2, migration `0024_teams`): a live
     * team of the whole organization or of the schedule's site (`team_out_of_scope`).
     */
    team_id: text("team_id").references(() => team.id),
    /**
     * Contracts §87.1 (migration `0036_certifications`): the skills the work needs (skill ids, ≤ 20,
     * each once); each generated work order copies them. Null or empty = none. Assigning someone
     * without a valid certification only warns (no invariant).
     */
    required_skill_ids: text("required_skill_ids", { mode: "json" }).$type<string[]>(),
    /**
     * The scan of the machine's label each generated work order asks for (contracts §89.2,
     * migration `0037_scan_confirm`): copied to the work order's `require_scan`.
     */
    require_scan: text("require_scan", { enum: REQUIRE_SCAN }).notNull().default("none"),
    /**
     * Nested PM (contracts §98, migration `0044_pm_groups`): the calendar schedules of the same asset
     * and site, with a shorter interval, this one absorbs — when it generates a work order, their
     * occurrences in its window are skipped and their checklists ride along as sections
     * (`packages/schema/src/pm-groups.ts`). Null or empty = none.
     */
    absorbs_ids: text("absorbs_ids", { mode: "json" }).$type<string[]>(),
    ...editableColumns(),
  },
  (t) => [
    index("pm_schedule_site_idx").on(t.site_id),
    index("pm_schedule_asset_idx").on(t.asset_id),
  ],
);

/**
 * One answer to one checklist item of a work order (contracts §24, §38), append-only: the newest
 * row per item wins, a correction is a new row (or a retract). The item's kind says which column
 * carries the answer: `pass` (pass_fail), `text`, `value` (number), `blob_sha` (photo: the same
 * hash as the `attachment_link` of the work order, decision 5 of part VII).
 */
export const checklist_result = sqliteTable(
  "checklist_result",
  {
    id: id(),
    work_order_id: text("work_order_id")
      .notNull()
      .references(() => work_order.id),
    item_id: text("item_id").notNull(),
    pass: integer("pass", { mode: "boolean" }),
    text: text("text"),
    /** A `number` item's reading (migration `0013_checklist_meters`). */
    value: real("value"),
    /** A `photo` item's picture (migration `0013_checklist_meters`). */
    blob_sha: text("blob_sha"),
    /**
     * The asset of a round this answer is for (contracts §62, migration `0022_work_order_assets`):
     * the work order's main asset or one of its `work_order_asset` rows; null = the main asset, as
     * every answer before §62.
     */
    asset_id: text("asset_id").references(() => asset.id),
    /**
     * A signature answer in electronic records mode (contracts §108.4, migration
     * `00NN_electronic_records`): the `signature_proof` the server wrote when the signer typed
     * their password; null otherwise. Deliberately no FK (the proof may arrive in the same push).
     */
    proof_id: text("proof_id"),
    ...appendOnlyColumns(),
  },
  (t) => [index("checklist_result_wo_idx").on(t.work_order_id, t.at)],
);
