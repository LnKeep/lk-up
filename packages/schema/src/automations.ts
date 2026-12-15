// Automations «if → then», escalations and request routing (plan 6.1 П4; contracts §119): the
// constants, types and pure helpers the server's engine and the Settings pages share. A rule is
// server-only and edited online; this file knows its shape and nothing about a table or a
// database. `AUTOMATION_TRIGGERS` is 119.2's table as data: which record a trigger is about, which
// conditions and which actions it allows. The Zod `automationRuleInput` checks the shape only —
// the references (an asset of the rule's site, a person with a membership there) are the server's
// checks at save (119.17, 119.18).

import { z } from "zod";
import { isUlid } from "./ids.ts";
import { DOWNTIME_REASONS } from "./tables/downtime.ts";
import { PRIORITIES, WO_STATUSES, WO_TYPES } from "./tables/work.ts";
import type { WebhookEventKind } from "./webhooks.ts";

// ----- the catalog -----

/**
 * The event triggers (119.2): kinds of §116's catalog. `request.accepted` / `.rejected` (the
 * triage itself), the purchase-order moves after submission (money), `asset.created` (set-up and
 * imports) and `meter.reading` (machine volume) are not offered.
 */
export const AUTOMATION_EVENT_KINDS = [
  "request.created",
  "work_order.created",
  "work_order.status_changed",
  "work_order.done",
  "downtime.started",
  "downtime.ended",
  "part.below_min",
] as const satisfies readonly WebhookEventKind[];
export type AutomationEventKind = (typeof AUTOMATION_EVENT_KINDS)[number];

/** «No change for N minutes» (119.3): the record stays in the wait's state. */
export const AUTOMATION_WAIT_KINDS = [
  "request.new",
  "work_order.unassigned",
  "work_order.not_started",
  "work_order.overdue",
  "work_order.on_hold",
  "downtime.running",
  "purchase_order.submitted",
] as const;
export type AutomationWaitKind = (typeof AUTOMATION_WAIT_KINDS)[number];

export const AUTOMATION_TRIGGER_KINDS = ["event", "wait"] as const;
export type AutomationTriggerKind = (typeof AUTOMATION_TRIGGER_KINDS)[number];

export const AUTOMATION_ACTION_TYPES = [
  "assign",
  "set_team",
  "raise_priority",
  "set_category",
  "set_due",
  "create_work_order",
  "notify",
  "post_webhook",
] as const;
export type AutomationActionType = (typeof AUTOMATION_ACTION_TYPES)[number];

/** The conditions a rule may carry (119.4); every given one must hold. */
export const AUTOMATION_CONDITION_KEYS = [
  "asset_ids",
  "category_ids",
  "priorities",
  "wo_types",
  "statuses",
  "downtime_reasons",
  "shift_id",
] as const;
export type AutomationConditionKey = (typeof AUTOMATION_CONDITION_KEYS)[number];

/** The records an automation reads: the entity of each trigger. */
export type AutomationEntity =
  | "request"
  | "work_order"
  | "downtime_event"
  | "part"
  | "purchase_order";

/** One row of 119.2's table. */
export interface AutomationTriggerSpec {
  kind: AutomationTriggerKind;
  /** The event kind or the wait kind. */
  name: AutomationEventKind | AutomationWaitKind;
  /** The trigger with `.` → `_`: the variant of `automation_notice` (119.6, 119.22). */
  line: AutomationLine;
  entity: AutomationEntity;
  /** `shift_id` is allowed on every trigger. */
  conditions: readonly AutomationConditionKey[];
  actions: readonly AutomationActionType[];
}

const spec = (
  kind: AutomationTriggerKind,
  name: AutomationEventKind | AutomationWaitKind,
  line: AutomationLine,
  entity: AutomationEntity,
  conditions: readonly AutomationConditionKey[],
  actions: readonly AutomationActionType[],
): AutomationTriggerSpec => ({
  kind,
  name,
  line,
  entity,
  conditions: [...conditions, "shift_id"],
  actions,
});

/** The fields every record condition set shares, by trigger family. */
const ASSET_CAT_PRIO = ["asset_ids", "category_ids", "priorities"] as const;
const WO_CONDITIONS = [...ASSET_CAT_PRIO, "wo_types"] as const;
const STOP_CONDITIONS = ["asset_ids", "downtime_reasons"] as const;

/** 119.2 as data, in the order the editor lists the triggers (events, then waits). */
export const AUTOMATION_TRIGGERS: readonly AutomationTriggerSpec[] = [
  spec("event", "request.created", "request_created", "request", ASSET_CAT_PRIO, [
    "raise_priority",
    "set_category",
    "notify",
    "post_webhook",
  ]),
  spec("event", "work_order.created", "work_order_created", "work_order", WO_CONDITIONS, [
    "assign",
    "set_team",
    "raise_priority",
    "set_category",
    "set_due",
    "notify",
    "post_webhook",
  ]),
  spec(
    "event",
    "work_order.status_changed",
    "work_order_status_changed",
    "work_order",
    [...WO_CONDITIONS, "statuses"],
    ["notify", "post_webhook"],
  ),
  spec("event", "work_order.done", "work_order_done", "work_order", WO_CONDITIONS, [
    "create_work_order",
    "notify",
    "post_webhook",
  ]),
  spec("event", "downtime.started", "downtime_started", "downtime_event", STOP_CONDITIONS, [
    "create_work_order",
    "notify",
    "post_webhook",
  ]),
  spec("event", "downtime.ended", "downtime_ended", "downtime_event", STOP_CONDITIONS, [
    "notify",
    "post_webhook",
  ]),
  spec(
    "event",
    "part.below_min",
    "part_below_min",
    "part",
    ["category_ids"],
    ["notify", "post_webhook"],
  ),
  spec("wait", "request.new", "request_new", "request", ASSET_CAT_PRIO, [
    "raise_priority",
    "set_category",
    "notify",
    "post_webhook",
  ]),
  spec("wait", "work_order.unassigned", "work_order_unassigned", "work_order", WO_CONDITIONS, [
    "assign",
    "set_team",
    "raise_priority",
    "notify",
    "post_webhook",
  ]),
  spec("wait", "work_order.not_started", "work_order_not_started", "work_order", WO_CONDITIONS, [
    "assign",
    "set_team",
    "raise_priority",
    "notify",
    "post_webhook",
  ]),
  spec("wait", "work_order.overdue", "work_order_overdue", "work_order", WO_CONDITIONS, [
    "assign",
    "set_team",
    "raise_priority",
    "notify",
    "post_webhook",
  ]),
  spec("wait", "work_order.on_hold", "work_order_on_hold", "work_order", WO_CONDITIONS, [
    "raise_priority",
    "notify",
    "post_webhook",
  ]),
  spec("wait", "downtime.running", "downtime_running", "downtime_event", STOP_CONDITIONS, [
    "notify",
    "post_webhook",
  ]),
  spec(
    "wait",
    "purchase_order.submitted",
    "purchase_order_submitted",
    "purchase_order",
    [],
    ["notify", "post_webhook"],
  ),
];

/** The variants of `automation_notice` (119.22): each trigger with `.` → `_`. */
export const AUTOMATION_LINES = [
  "request_created",
  "work_order_created",
  "work_order_status_changed",
  "work_order_done",
  "downtime_started",
  "downtime_ended",
  "part_below_min",
  "request_new",
  "work_order_unassigned",
  "work_order_not_started",
  "work_order_overdue",
  "work_order_on_hold",
  "downtime_running",
  "purchase_order_submitted",
] as const;
export type AutomationLine = (typeof AUTOMATION_LINES)[number];

/** The row of 119.2 for a trigger, or undefined for a name the catalog does not know. */
export function automationTriggerSpec(
  kind: unknown,
  name: unknown,
): AutomationTriggerSpec | undefined {
  return AUTOMATION_TRIGGERS.find((s) => s.kind === kind && s.name === name);
}

/** Why a rule pauses itself (119.14): its actions kept failing, it fired too often, its owner lost the right. */
export const AUTOMATION_PAUSE_REASONS = ["failing", "flood", "owner"] as const;
export type AutomationPauseReason = (typeof AUTOMATION_PAUSE_REASONS)[number];

/** The states of one run (119.11, 119.15). */
export const AUTOMATION_RUN_STATUSES = ["pending", "done", "partial", "skipped", "failed"] as const;
export type AutomationRunStatus = (typeof AUTOMATION_RUN_STATUSES)[number];

/** What one action of a run ended as. */
export const AUTOMATION_RESULT_STATUSES = ["done", "skipped", "failed"] as const;
export type AutomationResultStatus = (typeof AUTOMATION_RESULT_STATUSES)[number];

// ----- limits (119) -----

/** Most rules one server keeps. */
export const AUTOMATION_MAX = 50;
export const AUTOMATION_NAME_MAX = 80;
export const AUTOMATION_ACTIONS_MAX = 5;
/** Ids in a condition list. */
export const AUTOMATION_IDS_MAX = 20;
export const AUTOMATION_RECIPIENTS_MAX = 10;
/** People one `notify` reaches in a run; the rest are cut (the result says `cut`). */
export const AUTOMATION_PEOPLE_MAX = 50;
export const AUTOMATION_NOTE_MAX = 200;
/** A note once its placeholders are filled. */
export const AUTOMATION_NOTE_FILLED_MAX = 300;
/** `after_min` and `repeat_min`, in minutes. */
export const AUTOMATION_WAIT_MIN = 5;
export const AUTOMATION_WAIT_MAX = 43_200;
export const AUTOMATION_REPEAT_TIMES_MAX = 10;
/** `set_due { minutes }`. */
export const AUTOMATION_DUE_MIN = 15;
export const AUTOMATION_DUE_MAX = 43_200;
/** Rules that may run for one event (the rest: a `skipped` run, `too_many_rules`). */
export const AUTOMATION_RULES_PER_EVENT = 10;
/** The 61st run of a rule inside one minute is a flood. */
export const AUTOMATION_RUNS_PER_MINUTE = 60;
/** Failed or partial runs in a row after which a rule pauses itself. */
export const AUTOMATION_PAUSE_AFTER = 5;
export const AUTOMATION_KEEP_DAYS = 30;
/** The clock's period. */
export const AUTOMATION_TICK_MS = 30_000;
/** Throws (not refusals) of one run before it is `failed`. */
export const AUTOMATION_RUN_ATTEMPTS = 5;
export const AUTOMATION_ERROR_MAX = 500;

// ----- the rule (119.1) -----

export type AutomationPriority = (typeof PRIORITIES)[number];
export type AutomationWoType = (typeof WO_TYPES)[number];
export type AutomationWoStatus = (typeof WO_STATUSES)[number];
export type AutomationDowntimeReason = (typeof DOWNTIME_REASONS)[number];

export type AutomationRecipient =
  | { person_id: string }
  | { team_id: string }
  | { role: "site_managers" }
  | { assignee: true }
  | { category_responsible: true };

export type AutomationAction =
  | { type: "assign"; to: { person_id: string } | { category_responsible: true } }
  | { type: "set_team"; team_id: string }
  | { type: "raise_priority"; priority: AutomationPriority }
  | { type: "set_category"; category_id: string }
  | { type: "set_due"; minutes: number }
  | { type: "create_work_order"; template_id: string; assign_to: { person_id: string } | null }
  | { type: "notify"; to: AutomationRecipient[]; note: string | null }
  | { type: "post_webhook"; webhook_id: string };

export interface AutomationConditions {
  asset_ids?: string[];
  category_ids?: string[];
  priorities?: AutomationPriority[];
  wo_types?: AutomationWoType[];
  statuses?: AutomationWoStatus[];
  downtime_reasons?: AutomationDowntimeReason[];
  shift_id?: string | null;
}

export type AutomationTrigger =
  | { kind: "event"; event: AutomationEventKind }
  | {
      kind: "wait";
      wait: AutomationWaitKind;
      after_min: number;
      repeat_min: number | null;
      repeat_max: number;
    };

export interface AutomationRuleInput {
  name: string;
  site_id: string | null;
  active: boolean;
  trigger: AutomationTrigger;
  conditions: AutomationConditions;
  actions: AutomationAction[];
}

/** The trigger's name as the `trigger` column and the trigger spec carry it. */
export function triggerName(trigger: AutomationTrigger): AutomationEventKind | AutomationWaitKind {
  return trigger.kind === "event" ? trigger.event : trigger.wait;
}

// ----- the marker of a rule's op (119.8, 119.16, 119.17 d) -----

/**
 * The `_rule` metadata of an op a rule made: the rule's id and nothing else. The rule's name never
 * travels in an op — every device that pulls the record would get it, whatever History shows
 * that reader. History's `rule_name` is filled on the server when the line is written (119.16).
 */
export interface AutomationRuleMeta {
  id: string;
}

/**
 * The `_rule` of an op payload when it has the shape `{ id: <ULID> }` and nothing else, else null.
 * The shape alone does not make an op a rule's: only the system actor's ops count (`actor_id ===
 * SYSTEM_ACTOR_ID`, which only the server's own node can sign), so on a device's or a token's op
 * this is ignored metadata (119.17 d).
 */
export function ruleMetaOf(payload: unknown): AutomationRuleMeta | null {
  if (typeof payload !== "object" || payload === null) return null;
  const meta = (payload as Record<string, unknown>)._rule;
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return null;
  const keys = Object.keys(meta);
  if (keys.length !== 1 || keys[0] !== "id") return null;
  const { id } = meta as Record<string, unknown>;
  if (typeof id !== "string" || !isUlid(id)) return null;
  return { id };
}

// ----- the note (119.6) -----

/** The only placeholders a note may use. */
export const AUTOMATION_NOTE_PLACEHOLDERS = [
  "number",
  "title",
  "asset",
  "site",
  "minutes",
  "rule",
] as const;
export type AutomationNotePlaceholder = (typeof AUTOMATION_NOTE_PLACEHOLDERS)[number];

const PLACEHOLDER = /\{([^{}]*)\}/g;

/**
 * Why a note cannot be saved, or null: longer than `AUTOMATION_NOTE_MAX` characters, or a `{…}`
 * that is not one of the six placeholders. A note is plain text — never markup, never a template
 * language.
 */
export function noteProblem(note: string): "note_too_long" | "note_placeholder" | null {
  if (note.length > AUTOMATION_NOTE_MAX) return "note_too_long";
  const known: readonly string[] = AUTOMATION_NOTE_PLACEHOLDERS;
  for (const m of note.matchAll(PLACEHOLDER)) {
    if (!known.includes(m[1] ?? "")) return "note_placeholder";
  }
  return null;
}

/**
 * The note with its placeholders filled from language-neutral values (a missing or null value is
 * an empty string), cut to `AUTOMATION_NOTE_FILLED_MAX` characters with «…». The values come from
 * records people typed: the result is text, and every channel shows it as text.
 */
export function fillNote(
  note: string,
  values: Partial<Record<AutomationNotePlaceholder, string | number | null>>,
): string {
  const known: readonly string[] = AUTOMATION_NOTE_PLACEHOLDERS;
  const filled = note.replace(PLACEHOLDER, (whole, key: string) => {
    if (!known.includes(key)) return whole;
    const value = values[key as AutomationNotePlaceholder];
    return value === null || value === undefined ? "" : String(value);
  });
  return filled.length > AUTOMATION_NOTE_FILLED_MAX
    ? `${filled.slice(0, AUTOMATION_NOTE_FILLED_MAX - 1)}…`
    : filled;
}

// ----- the shape (Zod) -----

const idSchema = z.string().min(1).max(64);
const idList = z.array(idSchema).max(AUTOMATION_IDS_MAX);
const wait = z.number().int().min(AUTOMATION_WAIT_MIN).max(AUTOMATION_WAIT_MAX);

const recipient = z.union([
  z.object({ person_id: idSchema }).strict(),
  z.object({ team_id: idSchema }).strict(),
  z.object({ role: z.literal("site_managers") }).strict(),
  z.object({ assignee: z.literal(true) }).strict(),
  z.object({ category_responsible: z.literal(true) }).strict(),
]);

const action = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("assign"),
      to: z.union([
        z.object({ person_id: idSchema }).strict(),
        z.object({ category_responsible: z.literal(true) }).strict(),
      ]),
    })
    .strict(),
  z.object({ type: z.literal("set_team"), team_id: idSchema }).strict(),
  z.object({ type: z.literal("raise_priority"), priority: z.enum(PRIORITIES) }).strict(),
  z.object({ type: z.literal("set_category"), category_id: idSchema }).strict(),
  z
    .object({
      type: z.literal("set_due"),
      minutes: z.number().int().min(AUTOMATION_DUE_MIN).max(AUTOMATION_DUE_MAX),
    })
    .strict(),
  z
    .object({
      type: z.literal("create_work_order"),
      template_id: idSchema,
      assign_to: z.object({ person_id: idSchema }).strict().nullable(),
    })
    .strict(),
  z
    .object({
      type: z.literal("notify"),
      to: z.array(recipient).min(1).max(AUTOMATION_RECIPIENTS_MAX),
      note: z.string().nullable(),
    })
    .strict(),
  z.object({ type: z.literal("post_webhook"), webhook_id: idSchema }).strict(),
]);

const trigger = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("event"), event: z.enum(AUTOMATION_EVENT_KINDS) }).strict(),
  z
    .object({
      kind: z.literal("wait"),
      wait: z.enum(AUTOMATION_WAIT_KINDS),
      after_min: wait,
      repeat_min: wait.nullable(),
      repeat_max: z.number().int().min(0).max(AUTOMATION_REPEAT_TIMES_MAX),
    })
    .strict()
    .refine((t) => (t.repeat_min === null ? t.repeat_max === 0 : t.repeat_max >= 1), {
      message: "repeat_max: 0 without repeat_min, 1–10 with it",
      path: ["repeat_max"],
    }),
]);

const conditions = z
  .object({
    asset_ids: idList.optional(),
    category_ids: idList.optional(),
    priorities: z.array(z.enum(PRIORITIES)).max(PRIORITIES.length).optional(),
    wo_types: z.array(z.enum(WO_TYPES)).max(WO_TYPES.length).optional(),
    statuses: z.array(z.enum(WO_STATUSES)).max(WO_STATUSES.length).optional(),
    downtime_reasons: z.array(z.enum(DOWNTIME_REASONS)).max(DOWNTIME_REASONS.length).optional(),
    shift_id: idSchema.nullable().optional(),
  })
  .strict();

/**
 * The body of a rule (119.1), shape only: types, enums and bounds. What needs state — a name
 * unique in the site, an asset of the site, a person with a membership there, a trigger's allowed
 * conditions and actions — is the server's check at save (119.17, 119.18), and the engine's read
 * of every stored rule (a row it cannot parse is a rule that does not run).
 */
export const automationRuleInput = z
  .object({
    name: z.string().trim().min(1).max(AUTOMATION_NAME_MAX),
    site_id: idSchema.nullable(),
    active: z.boolean(),
    trigger,
    conditions,
    actions: z.array(action).min(1).max(AUTOMATION_ACTIONS_MAX),
  })
  .strict();

/** The conditions and actions of a stored rule row, parsed with the same shape; null when they do not parse. */
export function parseStoredRule(parts: {
  conditions: unknown;
  actions: unknown;
}): { conditions: AutomationConditions; actions: AutomationAction[] } | null {
  const c = conditions.safeParse(parts.conditions);
  const a = z.array(action).min(1).max(AUTOMATION_ACTIONS_MAX).safeParse(parts.actions);
  if (!c.success || !a.success) return null;
  return { conditions: c.data as AutomationConditions, actions: a.data as AutomationAction[] };
}

/** One entry of a run's `results` (119.15). */
export interface AutomationRunResult {
  type: AutomationActionType;
  status: AutomationResultStatus;
  /** Why it was skipped or failed (`already_set`, `owner_not_allowed: …`); null when done. */
  reason: string | null;
  /** The op ids this action pushed. */
  op_ids: string[];
  /** The record an action made (a work order). */
  created: { entity: string; id: string } | null;
  /** The people a `notify` reached. */
  people: string[];
  /** More people than `AUTOMATION_PEOPLE_MAX` were due: the rest were cut. */
  cut?: true;
}
