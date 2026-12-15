import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import {
  AUTOMATION_PAUSE_REASONS,
  AUTOMATION_RUN_STATUSES,
  AUTOMATION_TRIGGER_KINDS,
  type AutomationAction,
  type AutomationConditions,
  type AutomationRunResult,
} from "../automations.ts";
import { site } from "./core.ts";
import { person } from "./people.ts";

// Server-only (contracts §119, migration `00NN_automations`): never synced, never pulled, carried by
// the snapshot like `webhook` and `person_secret` (a restore brings them back as they were).

/**
 * An automation rule (contracts §119.1): when (`trigger_kind` + `trigger`, with `after_min` and the
 * repeats for a wait), where (`site_id`, null = every site), only if (`conditions`), then
 * (`actions`, run in order). `owner_id` is whoever last saved it: its writes are checked as that
 * person at execution (119.11). `active_since` is the moment the rule began watching — a wait rule
 * watches only what enters its state after it ("from now on", 119.9).
 */
export const automation_rule = sqliteTable(
  "automation_rule",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    site_id: text("site_id").references(() => site.id),
    position: integer("position").notNull(),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    trigger_kind: text("trigger_kind", { enum: AUTOMATION_TRIGGER_KINDS }).notNull(),
    /** The event kind or the wait kind (`AUTOMATION_TRIGGERS`). */
    trigger: text("trigger").notNull(),
    after_min: integer("after_min"),
    repeat_min: integer("repeat_min"),
    repeat_max: integer("repeat_max").notNull().default(0),
    conditions: text("conditions", { mode: "json" }).$type<AutomationConditions>().notNull(),
    actions: text("actions", { mode: "json" }).$type<AutomationAction[]>().notNull(),
    owner_id: text("owner_id")
      .notNull()
      .references(() => person.id),
    active_since: integer("active_since").notNull(),
    paused_reason: text("paused_reason", { enum: AUTOMATION_PAUSE_REASONS }),
    paused_at: integer("paused_at"),
    /** Failed or partial runs in a row; a done run sets 0, a skipped one leaves it. */
    failures: integer("failures").notNull().default(0),
    last_run_at: integer("last_run_at"),
    last_status: text("last_status"),
    created_by: text("created_by").notNull(),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
  },
  (t) => [index("automation_rule_site_idx").on(t.site_id)],
);

/**
 * One run of one rule for one trigger moment (contracts §119.7, §119.10, §119.15): `source` is the
 * event id or the timer id, `step` 0 for an event and the firing's number for a wait.
 * `(rule_id, source, step)` is unique, so a re-handed batch or a second runner adds nothing.
 * `plan` is the rule's actions as they were; `results` what each ended as. No foreign key: the
 * delete route deletes a rule's runs itself. Kept 30 days.
 */
export const automation_run = sqliteTable(
  "automation_run",
  {
    id: text("id").primaryKey(),
    rule_id: text("rule_id").notNull(),
    rule_name: text("rule_name").notNull(),
    trigger: text("trigger").notNull(),
    source: text("source").notNull(),
    step: integer("step").notNull().default(0),
    entity: text("entity").notNull(),
    entity_id: text("entity_id").notNull(),
    site_id: text("site_id"),
    /** The triggering op's epoch and seq (null for a wait). */
    epoch: text("epoch"),
    seq: integer("seq"),
    /** Minutes the record had waited (a wait). */
    minutes: integer("minutes"),
    plan: text("plan", { mode: "json" }).$type<AutomationAction[]>().notNull(),
    results: text("results", { mode: "json" }).$type<AutomationRunResult[]>(),
    status: text("status", { enum: AUTOMATION_RUN_STATUSES }).notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    next_at: integer("next_at"),
    error: text("error"),
    created_at: integer("created_at").notNull(),
    finished_at: integer("finished_at"),
  },
  (t) => [
    uniqueIndex("automation_run_source_uq").on(t.rule_id, t.source, t.step),
    index("automation_run_due_idx").on(t.status, t.next_at),
    index("automation_run_rule_idx").on(t.rule_id, t.created_at),
    index("automation_run_record_idx").on(t.entity, t.entity_id),
  ],
);

/**
 * The clock of a wait rule for one record (contracts §119.9): armed while the record stays in the
 * wait's state. `state_key` is the `op_id`s of the clocks of the state's fields (119.3): a write
 * of any of them ends the episode. `since` is when the state began, `anchor_at` the later of that
 * and when the server saw it; `step` the next firing, `next_at` its time (null = no step left, the
 * row stays until the record leaves). Unique per (rule, record, key).
 */
export const automation_timer = sqliteTable(
  "automation_timer",
  {
    id: text("id").primaryKey(),
    rule_id: text("rule_id").notNull(),
    entity: text("entity").notNull(),
    entity_id: text("entity_id").notNull(),
    site_id: text("site_id"),
    state_key: text("state_key").notNull(),
    since: integer("since").notNull(),
    anchor_at: integer("anchor_at").notNull(),
    step: integer("step").notNull().default(0),
    next_at: integer("next_at"),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("automation_timer_key_uq").on(t.rule_id, t.entity_id, t.state_key),
    index("automation_timer_due_idx").on(t.next_at),
    index("automation_timer_record_idx").on(t.entity_id),
  ],
);
