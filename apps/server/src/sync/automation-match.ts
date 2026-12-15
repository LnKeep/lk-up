// Automations (contracts §119.2–119.4, §119.8–119.10): the pure matching. A stored rule parsed into
// something the engine can trust; whether a record satisfies a rule's conditions (the asset walk
// with a cycle, `shiftRunningAt` across midnight and a clock change); what a wait's state is
// (`waitInfo`: in it or not, the key of the episode, since when) and when its steps fall. Nothing
// here reads a database or the clock — the service (`automations.ts`) hands it records and times.

import {
  AUTOMATION_RULES_PER_EVENT,
  AUTOMATION_WAIT_MAX,
  AUTOMATION_WAIT_MIN,
  type AutomationAction,
  type AutomationActionType,
  type AutomationConditionKey,
  type AutomationConditions,
  type AutomationEntity,
  type AutomationEventKind,
  type AutomationTriggerKind,
  type AutomationTriggerSpec,
  type AutomationWaitKind,
  automationTriggerSpec,
  DEFAULT_DOWNTIME_REASON,
  isoWeekdayOf,
  isRemark,
  parseStoredRule,
  pmZone,
  shiftSpanOn,
  wallOf,
} from "@lkup/schema";
import { type EntityState, parseHlc } from "@lkup/sync";
import type { PmStateView } from "./pm.ts";
import type { WebhookEvent } from "./webhook-events.ts";

const MINUTE_MS = 60_000;
/** The ancestors of an asset the walk looks at (119.4). */
export const ASSET_WALK_MAX = 32;
/** How far ahead a shift condition looks for the next run to postpone a firing to (119.10). */
export const SHIFT_LOOKAHEAD_DAYS = 8;

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * The column defaults the state does not carry: a record made without a field (an anonymous
 * `/report`, an old phone) has no key for it in `fields` — the schema's default stands for it, as
 * everywhere the server reads such a record (`status ?? "new"`).
 */
export const FIELD_DEFAULTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  request: { status: "new", priority: "medium" },
  work_order: { status: "open", priority: "medium", type: "corrective" },
  downtime_event: { reason: DEFAULT_DOWNTIME_REASON },
  purchase_order: { status: "draft" },
};

/** A field of a record, or the column's default when the record has none. */
export function fieldOf(
  entity: string,
  fields: Readonly<Record<string, unknown>>,
  key: string,
): unknown {
  const value = fields[key];
  return value === undefined || value === null ? (FIELD_DEFAULTS[entity]?.[key] ?? null) : value;
}

// ----- the stored rule -----

/** An `automation_rule` row as SQLite hands it over (`active` is 0 or 1, the lists are JSON text). */
export interface AutomationRuleRow {
  id: string;
  name: string;
  site_id: string | null;
  position: number;
  active: number;
  trigger_kind: string;
  trigger: string;
  after_min: number | null;
  repeat_min: number | null;
  repeat_max: number;
  conditions: string;
  actions: string;
  owner_id: string;
  active_since: number;
  paused_reason: string | null;
  paused_at: number | null;
  failures: number;
  last_run_at: number | null;
  last_status: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
}

/** A rule the engine can run: the row parsed and checked against its trigger's row of 119.2. */
export interface Rule {
  id: string;
  name: string;
  site_id: string | null;
  position: number;
  active: boolean;
  owner_id: string;
  active_since: number;
  kind: AutomationTriggerKind;
  /** The event kind or the wait kind. */
  trigger: AutomationEventKind | AutomationWaitKind;
  spec: AutomationTriggerSpec;
  after_min: number | null;
  repeat_min: number | null;
  repeat_max: number;
  conditions: AutomationConditions;
  actions: AutomationAction[];
}

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * The row as a rule, or null when it is not one the engine may run: a trigger the catalog does not
 * know, lists that do not parse, a condition or an action the trigger does not allow (the server
 * validates at save regardless of the editor — 119.2 — and trusts nothing it reads back), a wait
 * without its minutes. A rule that does not parse never runs.
 */
export function ruleOfRow(row: AutomationRuleRow): Rule | null {
  const spec = automationTriggerSpec(row.trigger_kind, row.trigger);
  if (!spec) return null;
  const parsed = parseStoredRule({ conditions: json(row.conditions), actions: json(row.actions) });
  if (!parsed) return null;
  const allowedConditions: readonly string[] = spec.conditions;
  for (const key of Object.keys(parsed.conditions)) {
    if (!allowedConditions.includes(key)) return null;
  }
  const allowedActions: readonly AutomationActionType[] = spec.actions;
  const seen = new Set<AutomationActionType>();
  for (const action of parsed.actions) {
    if (!allowedActions.includes(action.type)) return null;
    if (action.type !== "notify") {
      if (seen.has(action.type)) return null;
      seen.add(action.type);
    }
  }
  if (spec.kind === "wait") {
    if (!inRange(row.after_min, AUTOMATION_WAIT_MIN, AUTOMATION_WAIT_MAX)) return null;
    if (row.repeat_min === null) {
      if (row.repeat_max !== 0) return null;
    } else if (
      !inRange(row.repeat_min, AUTOMATION_WAIT_MIN, AUTOMATION_WAIT_MAX) ||
      !inRange(row.repeat_max, 1, 10)
    ) {
      return null;
    }
  }
  return {
    id: row.id,
    name: row.name,
    site_id: row.site_id,
    position: row.position,
    active: row.active === 1,
    owner_id: row.owner_id,
    active_since: row.active_since,
    kind: spec.kind,
    trigger: spec.name,
    spec,
    after_min: spec.kind === "wait" ? row.after_min : null,
    repeat_min: spec.kind === "wait" ? row.repeat_min : null,
    repeat_max: spec.kind === "wait" ? row.repeat_max : 0,
    conditions: parsed.conditions,
    actions: parsed.actions,
  };
}

/** The rules of a table in evaluation order: `(position, id)` (119.1). */
export function byPosition(
  a: Pick<Rule, "position" | "id">,
  b: Pick<Rule, "position" | "id">,
): number {
  return a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

// ----- the record under test -----

/** A live editable record a rule reads. */
export interface Subject {
  entity: AutomationEntity;
  id: string;
  state: Extract<EntityState, { cls: "editable" }>;
  /**
   * The site the rule's `site_id` is compared with: the record's own `site_id`, and for a part
   * the event's (the case's site — an org-wide part has none of its own, 119.4).
   */
  site_id: string | null;
}

/** The live editable record of `entity`/`id`, or null (gone, soft-deleted, an append-only row). */
export function subjectOf(
  state: PmStateView,
  entity: AutomationEntity,
  id: string,
  siteId?: string | null,
): Subject | null {
  const s = state.get(entity, id);
  if (s?.cls !== "editable" || s.fields.deleted_at != null) return null;
  return { entity, id, state: s, site_id: siteId === undefined ? str(s.fields.site_id) : siteId };
}

/** The asset a record is about: the request's, the work order's main one, the stop's (119.4). */
export function assetIdOf(subject: Subject): string | null {
  switch (subject.entity) {
    case "request":
    case "work_order":
    case "downtime_event":
      return str(subject.state.fields.asset_id);
    default:
      return null;
  }
}

/**
 * Whether the asset is one of `wanted` or under one: `parent_id` walked up at most
 * `ASSET_WALK_MAX` steps, a cycle stops the walk (119.4). An asset the state does not know ends
 * the walk too (a reference deleted later simply stops matching).
 */
export function assetUnder(
  state: PmStateView,
  assetId: string | null,
  wanted: ReadonlySet<string>,
): boolean {
  if (assetId === null) return false;
  const seen = new Set<string>();
  let current: string | null = assetId;
  for (let step = 0; step <= ASSET_WALK_MAX && current !== null; step++) {
    if (wanted.has(current)) return true;
    if (seen.has(current)) return false;
    seen.add(current);
    const asset: EntityState | undefined = state.get("asset", current);
    current = asset?.cls === "editable" ? str(asset.fields.parent_id) : null;
  }
  return false;
}

// ----- shifts (119.4, 119.10) -----

/** A shift as the conditions read it. */
export interface ShiftLike {
  starts: string;
  ends: string;
  days: readonly number[];
}

function dateOf(ms: number, zone: string): string {
  const w = wallOf(ms, zone);
  const pad = (n: number, width = 2): string => String(n).padStart(width, "0");
  return `${pad(w.y, 4)}-${pad(w.mo)}-${pad(w.d)}`;
}

/** `date` moved by `days` calendar days (`YYYY-MM-DD`). */
function addDays(date: string, days: number): string {
  const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  const pad = (n: number, width = 2): string => String(n).padStart(width, "0");
  return `${pad(t.getUTCFullYear(), 4)}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/**
 * Whether a run of the shift covers `at`: today's or yesterday's `shiftSpanOn` (in the site's
 * zone) whose start day's ISO weekday is one of the shift's `days` (a night shift that began last
 * evening is still running this morning, and one that ends at midnight covers no minute of the
 * next day). The span is real time: a night across a clock change is 7 or 9 hours.
 */
export function shiftRunningAt(shift: ShiftLike, at: number, zone: string): boolean {
  const z = pmZone(zone);
  const today = dateOf(at, z);
  for (const date of [today, addDays(today, -1)]) {
    if (!shift.days.includes(isoWeekdayOf(date))) continue;
    const span = shiftSpanOn(shift, date, z);
    if (span && span.start <= at && at < span.end) return true;
  }
  return false;
}

/**
 * The start of the next run of the shift after `at`, looking at most `SHIFT_LOOKAHEAD_DAYS` days
 * ahead; null when none begins (119.10: the timer then has nothing to wait for).
 */
export function nextShiftStart(shift: ShiftLike, at: number, zone: string): number | null {
  const z = pmZone(zone);
  const today = dateOf(at, z);
  for (let i = 0; i <= SHIFT_LOOKAHEAD_DAYS; i++) {
    const date = addDays(today, i);
    if (!shift.days.includes(isoWeekdayOf(date))) continue;
    const span = shiftSpanOn(shift, date, z);
    if (span && span.start > at) return span.start;
  }
  return null;
}

/** The shift a rule names, live and of the rule's site, or undefined (a reference deleted later stops matching). */
export function ruleShift(
  state: PmStateView,
  rule: Pick<Rule, "site_id" | "conditions">,
): ShiftLike | undefined {
  const id = rule.conditions.shift_id;
  if (!id) return undefined;
  const shift = state.get("shift", id);
  if (shift?.cls !== "editable" || shift.fields.deleted_at != null) return undefined;
  if (rule.site_id === null || shift.fields.site_id !== rule.site_id) return undefined;
  const { starts, ends, days } = shift.fields;
  if (typeof starts !== "string" || typeof ends !== "string" || !Array.isArray(days)) {
    return undefined;
  }
  return { starts, ends, days: days.filter((d): d is number => typeof d === "number") };
}

/** The zone of a site (`pmZone` of its timezone; UTC for a site the state does not know). */
export function siteZone(state: PmStateView, siteId: string | null): string {
  const site = siteId ? state.get("site", siteId) : undefined;
  return pmZone(site?.cls === "editable" ? site.fields.timezone : undefined);
}

// ----- conditions (119.4) -----

/**
 * What names the first condition a record failed: `site` (the rule's), `owner_scope` (an
 * organization-wide rule at a site where its owner has no role, 119.4) or one of the conditions.
 */
export type FailedCondition = "site" | "owner_scope" | AutomationConditionKey;

/** Whether the rule's owner has a role at a site (119.4): an organization-wide rule works only there. */
export type OwnerScope = (siteId: string) => boolean;

export interface ConditionOptions {
  /**
   * An organization-wide rule's owner scope. Given, a record at a site outside it fails
   * `owner_scope` — a non-match, not a failed run. Left out where the owner is not judged (a site
   * rule's owner leads its one site; an owner who fails the test of 119.11 is found by the run).
   */
  ownerScope?: OwnerScope;
  /** `work_order.status_changed`: the new status, the value `statuses` is compared with. */
  newStatus?: string | null;
  /**
   * A run's last look at its record (119.11): the conditions about the record are judged again, those
   * about the event — the new status — are not (the record may have moved on since).
   */
  recheck?: boolean;
  /**
   * Whether `shift_id` is judged. An event rule judges it at the moment of the event; a wait is
   * armed regardless (119.9) and the clock judges it when a timer is due (119.10).
   */
  shift?: { at: number } | null;
}

/**
 * The first failing condition of `rule` for `subject`, or null when every given one holds (an
 * empty list is absent; no OR — two rules do OR). The order is the order of the section.
 */
export function failedCondition(
  state: PmStateView,
  rule: Pick<Rule, "site_id" | "conditions">,
  subject: Subject,
  options: ConditionOptions = {},
): FailedCondition | null {
  const c = rule.conditions;
  const f = subject.state.fields;
  if (rule.site_id !== null && subject.site_id !== rule.site_id) return "site";
  if (
    rule.site_id === null &&
    options.ownerScope &&
    subject.site_id !== null &&
    !options.ownerScope(subject.site_id)
  ) {
    return "owner_scope";
  }
  if (c.asset_ids && c.asset_ids.length > 0) {
    if (!assetUnder(state, assetIdOf(subject), new Set(c.asset_ids))) return "asset_ids";
  }
  if (c.category_ids && c.category_ids.length > 0) {
    const category = str(f.category_id);
    if (category === null || !c.category_ids.includes(category)) return "category_ids";
  }
  if (c.priorities && c.priorities.length > 0) {
    const p = str(fieldOf(subject.entity, f, "priority"));
    if (p === null || !(c.priorities as readonly string[]).includes(p)) return "priorities";
  }
  if (c.wo_types && c.wo_types.length > 0) {
    const t = str(fieldOf(subject.entity, f, "type"));
    if (t === null || !(c.wo_types as readonly string[]).includes(t)) return "wo_types";
  }
  if (c.statuses && c.statuses.length > 0 && !options.recheck) {
    const s = options.newStatus ?? null;
    if (s === null || !(c.statuses as readonly string[]).includes(s)) return "statuses";
  }
  if (c.downtime_reasons && c.downtime_reasons.length > 0) {
    const r = str(fieldOf(subject.entity, f, "reason"));
    if (r === null || !(c.downtime_reasons as readonly string[]).includes(r)) {
      return "downtime_reasons";
    }
  }
  if (c.shift_id && options.shift) {
    const shift = ruleShift(state, rule);
    if (!shift) return "shift_id";
    if (!shiftRunningAt(shift, options.shift.at, siteZone(state, rule.site_id))) return "shift_id";
  }
  return null;
}

// ----- event rules (119.7) -----

/** The entity an event's `record` is a row of, as an automation entity. */
export function eventSubject(state: PmStateView, event: WebhookEvent): Subject | null {
  const entity = event.entity;
  if (
    entity !== "request" &&
    entity !== "work_order" &&
    entity !== "downtime_event" &&
    entity !== "part" &&
    entity !== "purchase_order"
  ) {
    return null;
  }
  // A part's site is the event's: an org-wide part has none of its own (119.4).
  return subjectOf(state, entity, String(event.record.id), event.site_id);
}

export interface EventMatch {
  ok: boolean;
  /** The first failing condition, or null when it matched or the rule is for another kind. */
  why: FailedCondition | "kind" | "record" | null;
}

/**
 * Whether an event triggers a rule: the rule is an event rule of the event's kind, the record
 * is still there, the rule's site is the record's (an organization-wide rule's owner has a role at
 * it, when `ownerScope` is given), and every condition holds. The shift condition is judged at `now`.
 */
export function matchEvent(
  state: PmStateView,
  rule: Rule,
  event: WebhookEvent,
  now: number,
  ownerScope?: OwnerScope,
): EventMatch {
  if (rule.kind !== "event" || rule.trigger !== event.kind) return { ok: false, why: "kind" };
  const subject = eventSubject(state, event);
  if (!subject) return { ok: false, why: "record" };
  const changed = event.changed?.status;
  const why = failedCondition(state, rule, subject, {
    newStatus:
      event.kind === "work_order.status_changed" ? String(changed?.[1] ?? "") || null : null,
    shift: { at: now },
    ...(ownerScope ? { ownerScope } : {}),
  });
  return why === null ? { ok: true, why: null } : { ok: false, why };
}

/** How many rules an event runs at most (119.7); the rest are written `skipped`. */
export const RULES_PER_EVENT = AUTOMATION_RULES_PER_EVENT;

// ----- waits (119.3) -----

/** Where a record stands in a wait's state: the key of the episode and when it began. */
export interface WaitInfo {
  /** The `op_id`s of the clocks of the state's fields, joined with `|`: a write of any ends the episode. */
  key: string;
  /** When the state began, in ms (the device's time of the write; `due_at` itself for an overdue). */
  since: number;
}

/** The clock of a field; a field without one reads the create's (`_clocks.created_at`). */
function clockOf(
  state: Extract<EntityState, { cls: "editable" }>,
  field: string,
): { op_id: string; physical: number } {
  const stamp = state._clocks[field] ?? state._clocks.created_at;
  if (!stamp) return { op_id: "-", physical: 0 };
  let physical = 0;
  try {
    physical = parseHlc(stamp.hlc).physical;
  } catch {
    // A stamp that does not parse has no time; the key still tells the writes apart.
  }
  return { op_id: stamp.op_id, physical };
}

const OPEN_STATUSES: readonly string[] = ["open", "in_progress", "on_hold"];

/**
 * Where a live record stands for a wait: null when it is not in the state (gone, soft-deleted,
 * the wrong status), else the key and the start (119.3's table). `stateKeyOf` is the key alone.
 */
export function waitInfo(
  wait: AutomationWaitKind,
  state: EntityState | undefined,
): WaitInfo | null {
  if (state?.cls !== "editable" || state.fields.deleted_at != null) return null;
  const f = state.fields;
  const status = clockOf(state, "status");
  const current = fieldOf(state.entity, f, "status");
  switch (wait) {
    case "request.new":
      // Contracts §165.4: a remark is outside the manager's triage, so no rule waits on one.
      return current === "new" && !isRemark(f)
        ? { key: status.op_id, since: status.physical }
        : null;
    case "work_order.unassigned": {
      if (current !== "open" || str(f.assignee_id) !== null) return null;
      const assignee = clockOf(state, "assignee_id");
      return {
        key: `${status.op_id}|${assignee.op_id}`,
        since: Math.max(status.physical, assignee.physical),
      };
    }
    case "work_order.not_started":
      return current === "open" ? { key: status.op_id, since: status.physical } : null;
    case "work_order.on_hold":
      return current === "on_hold" ? { key: status.op_id, since: status.physical } : null;
    case "work_order.overdue": {
      const due = f.due_at;
      if (typeof due !== "number" || !Number.isFinite(due)) return null;
      if (typeof current !== "string" || !OPEN_STATUSES.includes(current)) return null;
      return { key: clockOf(state, "due_at").op_id, since: due };
    }
    case "downtime.running": {
      if (f.ended_at != null) return null;
      const ended = clockOf(state, "ended_at");
      return { key: ended.op_id, since: ended.physical };
    }
    case "purchase_order.submitted":
      return current === "submitted" ? { key: status.op_id, since: status.physical } : null;
  }
}

/** The key of a wait's episode, or null when the record is not in the state. */
export function stateKeyOf(
  wait: AutomationWaitKind,
  state: EntityState | undefined,
): string | null {
  return waitInfo(wait, state)?.key ?? null;
}

/** The time of step `step` of an episode anchored at `anchorAt` (119.3): `anchor + (after + step × repeat) min`. */
export function stepTime(
  rule: Pick<Rule, "after_min" | "repeat_min">,
  anchorAt: number,
  step: number,
): number {
  return anchorAt + ((rule.after_min ?? 0) + step * (rule.repeat_min ?? 0)) * MINUTE_MS;
}

/** The last step an episode has: 0 without repeats, else `repeat_max`. */
export function lastStep(rule: Pick<Rule, "repeat_min" | "repeat_max">): number {
  return rule.repeat_min === null ? 0 : rule.repeat_max;
}

/**
 * The step after `fired` whose time is after `now` — steps missed while the server was down are
 * skipped, never fired in a burst (119.10) — or null when none is left.
 */
export function nextStep(
  rule: Pick<Rule, "after_min" | "repeat_min" | "repeat_max">,
  anchorAt: number,
  fired: number,
  now: number,
): { step: number; at: number } | null {
  for (let step = fired + 1; step <= lastStep(rule); step++) {
    const at = stepTime(rule, anchorAt, step);
    if (at > now) return { step, at };
  }
  return null;
}

/**
 * A record that newly entered a wait's state arms a timer only when it began after the rule did
 * ("from now on", 119.9): `since ≥ active_since`.
 */
export function armsFor(rule: Pick<Rule, "active_since">, info: WaitInfo): boolean {
  return info.since >= rule.active_since;
}
