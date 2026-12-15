import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { gl_code } from "./budgets.ts";
import { appendOnlyColumns, editableColumns, id } from "./common.ts";
import { site } from "./core.ts";
import { person } from "./people.ts";
import { work_order } from "./work.ts";

/** A labour entry is at most one day (contracts §40). */
export const LABOR_MINUTES_MAX = 1_440;
/** "Crane hire", "Contractor": the label of an additional cost (contracts §40). */
export const COST_LABEL_MAX = 80;
export const LABOR_NOTE_MAX = 2_000;
/** The longest estimate of a work order or a schedule: a week of minutes (contracts §64). */
export const ESTIMATE_MIN_MAX = 10_080;

/**
 * Time worked on a work order (plan 4.4 `LaborEntry`; contracts §40), append-only and
 * site-scoped, read with its work order: who, how many minutes, at which hourly rate (`rate_at`:
 * the person's `hourly_rate` when the entry was written, copied by the client from its replica so
 * a later rate change never rewrites history; null when the person has none), on which day
 * (`worked_on`, the start of that day in the site's zone), a note. A correction is a retract.
 */
export const labor_entry = sqliteTable(
  "labor_entry",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    work_order_id: text("work_order_id")
      .notNull()
      .references(() => work_order.id),
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    /** 1–1440. */
    minutes: integer("minutes").notNull(),
    /** Money per hour in the org's currency; null = no rate known, the total reads "incomplete". */
    rate_at: real("rate_at"),
    /** Unix ms of the day the work was done (the client stores the start of that day). */
    worked_on: integer("worked_on").notNull(),
    note: text("note"),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("labor_entry_wo_idx").on(t.work_order_id, t.at),
    index("labor_entry_site_idx").on(t.site_id),
    index("labor_entry_person_idx").on(t.person_id, t.worked_on),
  ],
);

/**
 * A cost on a work order that is neither labour nor a part (plan 4.4 `AdditionalCost`; contracts
 * §40): a contractor, a crane, a courier. Append-only, site-scoped, read with its work order; the
 * amount is in the org's currency. A correction is a retract.
 */
export const additional_cost = sqliteTable(
  "additional_cost",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    work_order_id: text("work_order_id")
      .notNull()
      .references(() => work_order.id),
    /** ≥ 0. */
    amount: real("amount").notNull(),
    /** 1–80 characters. */
    label: text("label").notNull(),
    note: text("note"),
    /**
     * An override of the GL code the cost is booked to (contracts §122.2), set at the append; null
     * = the work order's category's. An org-wide code or one of the cost's site.
     */
    gl_code_id: text("gl_code_id").references(() => gl_code.id),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("additional_cost_wo_idx").on(t.work_order_id, t.at),
    index("additional_cost_site_idx").on(t.site_id),
  ],
);

/**
 * A person's timer on a work order (contracts §64, decision 7; migration `0022_work_timers`): one
 * row per work order and person, its id derived from the pair (`timerKey`), read with the work
 * order. `started_at` is the instant the running timer started (unix ms) and null while it is
 * stopped; Stop writes the labour entries of the run and clears it in one batch. A person has at
 * most one running timer (the authority's `timer_running`).
 */
export const work_timer = sqliteTable(
  "work_timer",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    work_order_id: text("work_order_id")
      .notNull()
      .references(() => work_order.id),
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    /** Unix ms the run started; null = stopped. */
    started_at: integer("started_at"),
    ...editableColumns(),
  },
  (t) => [
    index("work_timer_wo_idx").on(t.work_order_id),
    index("work_timer_person_idx").on(t.person_id),
  ],
);
