// The PM screens (plan 3.3 items 6–7, 4.2; contracts §24, §38, §53) as pure functions: schedule
// form values ↔ payload, the patch an edit sends (only the changed fields), the checklist editor's
// moves (pass/fail, text, a number with a unit and limits, a photo, a section heading, a signature;
// a Required flag; "Show only when <item> is Fail / Pass"), the preview of the next due dates, a
// work order's checklist with the newest answer per item, which items are visible after those
// answers, whether a reading is out of limits and which visible required items still block Done.

import {
  type Actor,
  absorbsIdsOf,
  CHECKLIST_ITEM_KINDS,
  CHECKLIST_ITEMS_MAX,
  type ChecklistItem,
  type ChecklistItemKind,
  type ChecklistShowIf,
  canWrite,
  isAnswerableKind,
  PM_INTERVAL_MAX,
  PM_INTERVAL_UNITS,
  PM_LEAD_DAYS_DEFAULT,
  PM_LEAD_DAYS_MAX,
  PM_MODES,
  type PmIntervalUnit,
  type PmMode,
  PRIORITIES,
  type Priority,
  parsePayload,
  pmPlanOf,
  pmUpcoming,
  type RequireScan,
  type Row,
  requireScanOf,
  signatureMeaningOf,
  UNIT_MAX,
  ulid,
  visibleItemIds,
} from "@lkup/schema";
import { currentDueOf, lastDueOf } from "@lkup/schema/report-data";
import {
  type AnswerSlot,
  type AppendRow,
  countingAnswers,
  type EntityState,
  type Payload,
} from "@lkup/sync";
import {
  checkTrigger,
  emptyTrigger,
  type PmTriggerValues,
  type TriggerErrors,
  triggerCreateFields,
  triggerFromSchedule,
  triggerPatch,
} from "./pm-meter.ts";
import { estimateOf, estimateText, parseEstimate } from "./timer.ts";
import { dateInZone, endOfDayMs } from "./wo-form.ts";

/** What the inputs hold: strings for text, numbers and picks (`""` = none), dates as `YYYY-MM-DD`. */
export interface PmFormValues {
  title: string;
  description: string;
  asset_id: string;
  site_id: string;
  priority: Priority;
  assignee_id: string;
  interval_count: string;
  interval_unit: PmIntervalUnit;
  mode: PmMode;
  /** The first due date. */
  start_date: string;
  lead_days: string;
  /** Existing schedules: the date it waits for now; moving it postpones (contracts §24). */
  next_due_date: string;
  items: ChecklistItem[];
  /** A procedure of the library (contracts §53); `""` = the schedule's own checklist. */
  procedure_id: string;
  /** Calendar or Meter (contracts §54, `lib/pm-meter.ts`); a meter hides the calendar fields. */
  trigger: PmTriggerValues;
  /** How long the work should take (contracts §64), copied to each work order; `""` = none. */
  estimate: string;
  /** A round (contracts §62): the extra assets after `asset_id`, in order; one work order for all. */
  asset_ids: string[];
  /** The team each generated work order gets (contracts §69.2); `""` = none. */
  team_id: string;
  /**
   * The skills each generated work order needs (contracts §87.1): ids joined by commas, `""` =
   * none (the payload's `required_skill_ids`).
   */
  required_skills: string;
  /** The label scan each generated work order asks for (contracts §89.2). */
  require_scan: RequireScan;
  /**
   * Contracts §98: the shorter calendar schedules of the same asset this one absorbs (their
   * occurrences in its window ride in its work order); none on a meter schedule.
   */
  absorbs_ids: string[];
}

export const TITLE_MAX = 200;
export const DESCRIPTION_MAX = 20_000;
export const ITEM_LABEL_MAX = 200;

export function emptyPmForm(siteId = ""): PmFormValues {
  return {
    title: "",
    description: "",
    asset_id: "",
    site_id: siteId,
    priority: "medium",
    assignee_id: "",
    interval_count: "1",
    interval_unit: "month",
    mode: "fixed",
    start_date: "",
    lead_days: String(PM_LEAD_DAYS_DEFAULT),
    next_due_date: "",
    items: [],
    procedure_id: "",
    trigger: emptyTrigger(),
    estimate: "",
    asset_ids: [],
    team_id: "",
    required_skills: "",
    require_scan: "none",
    absorbs_ids: [],
  };
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function oneOf<T extends string>(list: readonly T[], value: unknown, fallback: T): T {
  return typeof value === "string" && (list as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function showIfOf(value: unknown): ChecklistShowIf | null {
  if (!isRecord(value) || typeof value.item !== "string") return null;
  return value.answer === "pass" || value.answer === "fail"
    ? { item: value.item, answer: value.answer }
    : null;
}

/** A checklist as the screens read it; a work order's copy may name its procedure (§53). */
export interface ChecklistView {
  version: number;
  items: ChecklistItem[];
  procedure_id?: string;
  procedure_title?: string;
}

/**
 * A checklist as a schedule, a procedure or a work order's `checklist_snapshot` holds it, read
 * defensively: items without an id or a label are skipped, an unknown kind reads as pass/fail, a
 * section keeps only its label. Null when the value is not a checklist at all.
 */
export function checklistOf(value: unknown): ChecklistView | null {
  if (!isRecord(value) || !Array.isArray(value.items)) return null;
  const items: ChecklistItem[] = [];
  for (const raw of value.items) {
    if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.label !== "string") continue;
    const item: ChecklistItem = {
      id: raw.id,
      label: raw.label,
      kind: oneOf(CHECKLIST_ITEM_KINDS, raw.kind, "pass_fail"),
    };
    if (item.kind !== "section") {
      if (raw.required === true) item.required = true;
      if (typeof raw.unit === "string" && raw.unit !== "") item.unit = raw.unit;
      if (typeof raw.min === "number" && Number.isFinite(raw.min)) item.min = raw.min;
      if (typeof raw.max === "number" && Number.isFinite(raw.max)) item.max = raw.max;
      if (raw.fail_creates_wo === true) item.fail_creates_wo = true;
      const showIf = showIfOf(raw.show_if);
      if (showIf) item.show_if = showIf;
      // Contracts §108.4: what a signature means («Reviewed by»); absent = performed.
      if (item.kind === "signature" && typeof raw.meaning === "string") {
        item.meaning = signatureMeaningOf(raw);
      }
    }
    items.push(item);
  }
  const version = typeof value.version === "number" && value.version >= 1 ? value.version : 1;
  const out: ChecklistView = { version, items };
  if (typeof value.procedure_id === "string") out.procedure_id = value.procedure_id;
  if (typeof value.procedure_title === "string") out.procedure_title = value.procedure_title;
  return out;
}

/**
 * The permission matrix repeated in the UI (plan 4.1, 5.11): may this person plan schedules on
 * any of their sites? Managers and up (contracts §24).
 */
export function mayPlanPm(actor: Actor | null): boolean {
  if (!actor) return false;
  return actor.site_ids.some((site_id) => canWrite(actor, "pm_schedule", "create", { site_id }).ok);
}

/** May this person edit this schedule? */
export function mayEditPm(actor: Actor | null, row: Row): boolean {
  if (!actor) return false;
  return canWrite(actor, "pm_schedule", "update", row, { title: "x" }).ok;
}

// A schedule's due date from the replica lives in @lkup/schema (contracts §91.3); kept here by name.
export { currentDueOf, lastDueOf };

/** The form prefilled from a schedule (`/pm/:id`). */
export function formFromSchedule(
  fields: Readonly<Record<string, unknown>>,
  lastDue: number | null,
  zone: string,
): PmFormValues {
  const start = fields.start_at;
  const due = currentDueOf(fields, lastDue, zone);
  return {
    title: text(fields.title),
    description: text(fields.description),
    asset_id: text(fields.asset_id),
    site_id: text(fields.site_id),
    priority: oneOf(PRIORITIES, fields.priority, "medium"),
    assignee_id: text(fields.assignee_id),
    interval_count: typeof fields.interval_count === "number" ? String(fields.interval_count) : "1",
    interval_unit: oneOf(PM_INTERVAL_UNITS, fields.interval_unit, "month"),
    mode: oneOf(PM_MODES, fields.mode, "fixed"),
    start_date: typeof start === "number" ? dateInZone(start, zone) : "",
    lead_days:
      typeof fields.lead_days === "number"
        ? String(fields.lead_days)
        : String(PM_LEAD_DAYS_DEFAULT),
    next_due_date: due === null ? "" : dateInZone(due, zone),
    items: checklistOf(fields.checklist)?.items ?? [],
    procedure_id: text(fields.procedure_id),
    trigger: triggerFromSchedule(fields),
    estimate: estimateText(estimateOf(fields)),
    asset_ids: Array.isArray(fields.asset_ids)
      ? fields.asset_ids.filter((id): id is string => typeof id === "string")
      : [],
    team_id: text(fields.team_id),
    required_skills: Array.isArray(fields.required_skill_ids)
      ? fields.required_skill_ids.filter((id): id is string => typeof id === "string").join(",")
      : "",
    require_scan: requireScanOf(fields.require_scan),
    absorbs_ids: absorbsIdsOf(fields),
  };
}

function intOf(value: string): number {
  return /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
}

/**
 * An item as the payload carries it: trimmed, and only the fields its kind uses (a unit and limits
 * on a number item; `fail_creates_wo` on a pass/fail item, contracts §48; `required` only when
 * set; a section nothing but its label, `show_if` on any other item, contracts §53).
 */
export function cleanItem(i: ChecklistItem): ChecklistItem {
  const out: ChecklistItem = { id: i.id, label: i.label.trim(), kind: i.kind };
  if (i.kind === "section") return out;
  if (i.required) out.required = true;
  if (i.kind === "number") {
    const unit = i.unit?.trim() ?? "";
    if (unit !== "") out.unit = unit;
    if (typeof i.min === "number" && Number.isFinite(i.min)) out.min = i.min;
    if (typeof i.max === "number" && Number.isFinite(i.max)) out.max = i.max;
  }
  if (i.kind === "pass_fail" && i.fail_creates_wo === true) out.fail_creates_wo = true;
  if (i.show_if) out.show_if = { item: i.show_if.item, answer: i.show_if.answer };
  // Contracts §108.4: a signature keeps its meaning; «Performed by» (the default) is written out
  // only when it was chosen.
  if (i.kind === "signature" && i.meaning) out.meaning = i.meaning;
  return out;
}

/**
 * Drops every `show_if` that no longer names an earlier pass/fail item (contracts §53: the item it
 * named was removed, moved below, or became another kind) — the editor runs it after each move.
 */
export function fixShowIf(items: readonly ChecklistItem[]): ChecklistItem[] {
  const earlier = new Set<string>();
  let changed = false;
  const out = items.map((item) => {
    let next = item;
    if (item.show_if && (item.kind === "section" || !earlier.has(item.show_if.item))) {
      const { show_if: _gone, ...rest } = item;
      next = rest;
      changed = true;
    }
    if (item.kind === "pass_fail") earlier.add(item.id);
    return next;
  });
  return changed ? out : [...items];
}

/** The pass/fail items before the one at `index`: what "Show only when …" may name (§53). */
export function showIfTargets(items: readonly ChecklistItem[], index: number): ChecklistItem[] {
  return items.slice(0, Math.max(0, index)).filter((i) => i.kind === "pass_fail");
}

function cleanItems(items: readonly ChecklistItem[]): ChecklistItem[] {
  return items.map(cleanItem);
}

function sameItems(a: readonly ChecklistItem[], b: readonly ChecklistItem[]): boolean {
  const x = cleanItems(a);
  const y = cleanItems(b);
  return (
    x.length === y.length && x.every((item, i) => JSON.stringify(item) === JSON.stringify(y[i]))
  );
}

/**
 * The `pm_schedule` create payload; empty optional fields are left out. A meter schedule keeps
 * the calendar fields filled and ignored (every 1 year from today, contracts §54).
 */
export function createPmPayload(values: PmFormValues, zone: string): Payload {
  if (values.trigger.trigger === "meter") {
    const today = dateInZone(Date.now(), zone);
    return {
      ...createPmPayload(
        {
          ...values,
          trigger: emptyTrigger(),
          interval_count: "1",
          interval_unit: "year",
          mode: "fixed",
          start_date: values.start_date || today,
          absorbs_ids: [],
        },
        zone,
      ),
      ...triggerCreateFields(values.trigger),
    };
  }
  const payload: Payload = {
    site_id: values.site_id,
    title: values.title.trim(),
    priority: values.priority,
    interval_count: intOf(values.interval_count),
    interval_unit: values.interval_unit,
    mode: values.mode,
    start_at: endOfDayMs(values.start_date, zone),
    lead_days: intOf(values.lead_days),
    active: true,
  };
  const description = values.description.trim();
  if (description !== "") payload.description = description;
  if (values.asset_id !== "") payload.asset_id = values.asset_id;
  if (values.assignee_id !== "") payload.assignee_id = values.assignee_id;
  if (values.items.length > 0) payload.checklist = { version: 1, items: cleanItems(values.items) };
  if (values.procedure_id !== "") payload.procedure_id = values.procedure_id;
  if (values.team_id !== "") payload.team_id = values.team_id;
  const skills = skillIdsOf(values.required_skills);
  if (skills.length > 0) payload.required_skill_ids = skills;
  const estimate = parseEstimate(values.estimate);
  if (typeof estimate === "number") payload.estimate_min = estimate;
  // Contracts §62: a round's extra assets (never the main one).
  const round = roundIdsOf(values);
  if (round.length > 0) payload.asset_ids = round;
  // Contracts §89.2: the label scan, only when one is asked for.
  if (values.require_scan !== "none") payload.require_scan = values.require_scan;
  // Contracts §98: what it absorbs, only when something.
  const absorbs = absorbsOf(values);
  if (absorbs.length > 0) payload.absorbs_ids = absorbs;
  return payload;
}

/** The form's Absorbs as the schedule keeps them: distinct, none on a meter schedule (§98). */
export function absorbsOf(values: Pick<PmFormValues, "absorbs_ids" | "trigger">): string[] {
  if (values.trigger.trigger === "meter") return [];
  return [...new Set(values.absorbs_ids)].filter((id) => id !== "");
}

/**
 * The form's extra assets as the schedule keeps them: distinct, never the main asset, none
 * without a main asset (a round starts from it).
 */
export function roundIdsOf(values: Pick<PmFormValues, "asset_id" | "asset_ids">): string[] {
  if (values.asset_id === "") return [];
  return [...new Set(values.asset_ids)].filter((id) => id !== "" && id !== values.asset_id);
}

/**
 * The update an edit sends: only what changed. A new first due date re-anchors the calendar
 * (`next_due_at: null`, the generator counts from the new start) unless the next due date was
 * moved too; a moved next due date postpones (contracts §24); a changed checklist gets the next
 * version. Empty = nothing to write.
 */
export function pmPatchFor(
  before: PmFormValues,
  after: PmFormValues,
  zone: string,
  checklistVersion: number,
): Payload {
  const patch: Payload = {};
  const trimmed = (v: string) => v.trim();
  if (trimmed(before.title) !== trimmed(after.title)) patch.title = trimmed(after.title);
  if (trimmed(before.description) !== trimmed(after.description)) {
    patch.description = trimmed(after.description) === "" ? null : trimmed(after.description);
  }
  for (const key of ["asset_id", "assignee_id", "procedure_id", "team_id"] as const) {
    if (before[key] !== after[key]) patch[key] = after[key] === "" ? null : after[key];
  }
  for (const key of ["site_id", "priority", "interval_unit", "mode"] as const) {
    if (before[key] !== after[key]) patch[key] = after[key];
  }
  for (const key of ["interval_count", "lead_days"] as const) {
    if (intOf(before[key]) !== intOf(after[key])) patch[key] = intOf(after[key]);
  }
  const startMoved = before.start_date !== after.start_date;
  if (startMoved) patch.start_at = endOfDayMs(after.start_date, zone);
  if (before.next_due_date !== after.next_due_date) {
    patch.next_due_at = after.next_due_date === "" ? null : endOfDayMs(after.next_due_date, zone);
  } else if (startMoved) {
    patch.next_due_at = null;
  }
  if (!sameItems(before.items, after.items)) {
    patch.checklist =
      after.items.length === 0
        ? null
        : { version: checklistVersion + 1, items: cleanItems(after.items) };
  }
  Object.assign(patch, triggerPatch(before.trigger, after.trigger, after.mode));
  const estimate = parseEstimate(after.estimate);
  if ((parseEstimate(before.estimate) ?? null) !== (estimate ?? null))
    patch.estimate_min = estimate ?? null;
  // Contracts §62: the round's extra assets, as a whole list (one field).
  const roundBefore = roundIdsOf(before);
  const roundAfter = roundIdsOf(after);
  if (roundBefore.join(",") !== roundAfter.join(",")) {
    patch.asset_ids = roundAfter.length > 0 ? roundAfter : null;
  }
  // Contracts §87.1: the required skills, as a whole list (one field).
  const skillsBefore = skillIdsOf(before.required_skills);
  const skillsAfter = skillIdsOf(after.required_skills);
  if (skillsBefore.join(",") !== skillsAfter.join(",")) {
    patch.required_skill_ids = skillsAfter.length > 0 ? skillsAfter : null;
  }
  if (before.require_scan !== after.require_scan) patch.require_scan = after.require_scan;
  // Contracts §98: what it absorbs, as a whole list (one field).
  const absorbsBefore = absorbsOf(before);
  const absorbsAfter = absorbsOf(after);
  if (absorbsBefore.join(",") !== absorbsAfter.join(",")) {
    patch.absorbs_ids = absorbsAfter.length > 0 ? absorbsAfter : null;
  }
  return patch;
}

/** The form's required skills (ids joined by commas) as a list: distinct, in order. */
export function skillIdsOf(text: string): string[] {
  const out: string[] = [];
  for (const id of text.split(",")) {
    const t = id.trim();
    if (t !== "" && !out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * Pause / Resume of a schedule (contracts §24): the update the schedule's bar writes, and each
 * row of a bulk Active / paused change (contracts §79.3). Empty when it is that way already.
 */
export function pmActivePatch(fields: Readonly<Record<string, unknown>>, active: boolean): Payload {
  return (fields.active !== false) === active ? {} : { active };
}

// ----- checks -----

export type PmFormProblem =
  | "title_required"
  | "title_too_long"
  | "description_too_long"
  | "site_required"
  | "interval_invalid"
  | "lead_invalid"
  | "start_required"
  | "date_invalid"
  | "too_many_items"
  | "item_label_required"
  | "item_label_too_long"
  | "item_unit_too_long"
  | "item_limits_invalid"
  | "estimate_invalid";

export interface PmFormErrors {
  fields: Partial<Record<keyof PmFormValues, PmFormProblem>>;
  /** Per checklist item id. */
  items: Record<string, PmFormProblem>;
  /** The meter trigger's fields (contracts §54). */
  trigger?: TriggerErrors;
}

export function hasErrors(errors: PmFormErrors): boolean {
  return (
    Object.keys(errors.fields).length > 0 ||
    Object.keys(errors.items).length > 0 ||
    Object.keys(errors.trigger ?? {}).length > 0
  );
}

/** The checks the form runs before the schema (wording lives in the page). */
export function checkPmForm(values: PmFormValues, existing = false): PmFormErrors {
  const fields: PmFormErrors["fields"] = {};
  const items: PmFormErrors["items"] = {};
  const title = values.title.trim();
  if (title === "") fields.title = "title_required";
  else if (title.length > TITLE_MAX) fields.title = "title_too_long";
  if (values.description.trim().length > DESCRIPTION_MAX) {
    fields.description = "description_too_long";
  }
  if (values.site_id === "") fields.site_id = "site_required";
  // A meter schedule ignores the calendar fields (contracts §54): only its trigger is checked.
  const calendar = values.trigger.trigger !== "meter";
  const count = intOf(values.interval_count);
  if (calendar && (!Number.isInteger(count) || count < 1 || count > PM_INTERVAL_MAX)) {
    fields.interval_count = "interval_invalid";
  }
  const lead = intOf(values.lead_days);
  if (calendar && (!Number.isInteger(lead) || lead < 0 || lead > PM_LEAD_DAYS_MAX)) {
    fields.lead_days = "lead_invalid";
  }
  if (calendar && values.start_date === "") fields.start_date = "start_required";
  else if (calendar && endOfDayMs(values.start_date, "UTC") === null) {
    fields.start_date = "date_invalid";
  }
  if (
    calendar &&
    existing &&
    values.next_due_date !== "" &&
    endOfDayMs(values.next_due_date, "UTC") === null
  ) {
    fields.next_due_date = "date_invalid";
  }
  if (parseEstimate(values.estimate) === undefined) fields.estimate = "estimate_invalid";
  if (values.items.length > CHECKLIST_ITEMS_MAX) fields.items = "too_many_items";
  for (const item of values.items) {
    const label = item.label.trim();
    if (label === "") items[item.id] = "item_label_required";
    else if (label.length > ITEM_LABEL_MAX) items[item.id] = "item_label_too_long";
    else if (item.kind === "number") {
      if ((item.unit?.trim().length ?? 0) > UNIT_MAX) items[item.id] = "item_unit_too_long";
      else if (
        typeof item.min === "number" &&
        typeof item.max === "number" &&
        Number.isFinite(item.min) &&
        Number.isFinite(item.max) &&
        item.min > item.max
      ) {
        items[item.id] = "item_limits_invalid";
      }
    }
  }
  const trigger = checkTrigger(values.trigger, values.asset_id);
  return Object.keys(trigger).length > 0 ? { fields, items, trigger } : { fields, items };
}

/** A syntactically valid id for validating a create before `localWrite` assigns the real one. */
const PLACEHOLDER_ID = "00000000000000000000000000";

/** The schema the authority validates with; null when the payload passes, else the reason. */
export function pmSchemaProblem(kind: "create" | "update", payload: Payload): string | null {
  const now = Date.now();
  const subject =
    kind === "create"
      ? { id: PLACEHOLDER_ID, created_at: now, updated_at: now, ...payload }
      : { ...payload, updated_at: now };
  const result = parsePayload("pm_schedule", kind, subject);
  return result.ok ? null : result.reason;
}

// ----- the checklist editor -----

/**
 * A blank item of `kind`; a photo item (contracts §38) and a signature (§53) are required by
 * default; a section never is.
 */
export function newItem(kind: ChecklistItemKind): ChecklistItem {
  const item: ChecklistItem = { id: ulid(), label: "", kind };
  if (kind === "photo" || kind === "signature") item.required = true;
  return item;
}

/** Moves the item at `index` by `delta` places (−1 up, +1 down); out of range = unchanged. */
export function moveItem(
  items: readonly ChecklistItem[],
  index: number,
  delta: number,
): ChecklistItem[] {
  const to = index + delta;
  if (index < 0 || index >= items.length || to < 0 || to >= items.length) return [...items];
  const out = [...items];
  const [item] = out.splice(index, 1);
  if (item) out.splice(to, 0, item);
  return out;
}

export function removeItem(items: readonly ChecklistItem[], id: string): ChecklistItem[] {
  return items.filter((i) => i.id !== id);
}

/**
 * The item with `patch` applied; `undefined` in the patch removes the field (an emptied limit).
 * A change of kind to something other than `number` drops the unit and the limits; away from
 * `pass_fail` it drops `fail_creates_wo` (contracts §48); to a section it drops everything but the
 * label (§53) — and a `show_if` that no longer names an earlier pass/fail item goes too.
 */
export function updateItem(
  items: readonly ChecklistItem[],
  id: string,
  patch: Partial<
    Pick<
      ChecklistItem,
      | "label"
      | "kind"
      | "required"
      | "unit"
      | "min"
      | "max"
      | "fail_creates_wo"
      | "show_if"
      | "meaning"
    >
  >,
): ChecklistItem[] {
  const next = items.map((i) => {
    if (i.id !== id) return i;
    const next: Record<string, unknown> = { ...i };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    if (next.kind !== "number") {
      delete next.unit;
      delete next.min;
      delete next.max;
    }
    if (next.kind !== "pass_fail") delete next.fail_creates_wo;
    if (next.kind !== "signature") delete next.meaning;
    if (next.kind === "section") {
      delete next.required;
      delete next.show_if;
    }
    return next as unknown as ChecklistItem;
  });
  return "kind" in patch ? fixShowIf(next) : next;
}

// ----- limits and readings -----

/** A number as a person typed it: up to three decimals, no trailing zeros. */
export function formatReading(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
}

/** `150–180 °C`, `≥ 150 °C`, `≤ 180 °C`; an empty string for an item without limits. */
export function formatLimits(item: Pick<ChecklistItem, "unit" | "min" | "max">): string {
  const tail = item.unit ? ` ${item.unit}` : "";
  const { min, max } = item;
  if (min !== undefined && max !== undefined) {
    return `${formatReading(min)}–${formatReading(max)}${tail}`;
  }
  if (min !== undefined) return `≥ ${formatReading(min)}${tail}`;
  if (max !== undefined) return `≤ ${formatReading(max)}${tail}`;
  return "";
}

/** Whether `value` lies outside the item's limits (an item without limits is never out). */
export function isOutOfLimits(item: Pick<ChecklistItem, "min" | "max">, value: number): boolean {
  return (
    (item.min !== undefined && value < item.min) || (item.max !== undefined && value > item.max)
  );
}

/**
 * Whether the server acts on this answer with a corrective work order (contracts §38, §48): a
 * reading outside the item's limits, or a Fail on a pass/fail item with `fail_creates_wo`.
 */
export function needsCorrective(item: ChecklistItem, a: ChecklistAnswer | undefined): boolean {
  if (!a) return false;
  if (item.kind === "number") return a.value !== null && isOutOfLimits(item, a.value);
  return item.kind === "pass_fail" && item.fail_creates_wo === true && a.pass === false;
}

/** The number a reading input holds, or null for an empty or unreadable one. */
export function parseReading(text: string): number | null {
  const trimmed = text.replace(/\s+/g, "").replace(",", ".");
  if (trimmed === "") return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

// ----- the preview -----

/**
 * The next due dates the schedule will have once saved: the record's fields with the form's
 * payload or patch on top (`pmUpcoming`). Null while the form cannot drive a calendar.
 */
export function previewDates(
  fields: Readonly<Record<string, unknown>>,
  lastDue: number | null,
  zone: string,
  count = 5,
): number[] | null {
  const plan = pmPlanOf(fields);
  return plan ? pmUpcoming(plan, lastDue, zone, count) : null;
}

// ----- answers on a work order -----

export interface ChecklistAnswer {
  pass: boolean | null;
  text: string | null;
  /** A number item's reading (contracts §38). */
  value: number | null;
  /** A photo item's picture: the hash of the attachment on the work order (contracts §38). */
  blob_sha: string | null;
  by: string | null;
  at: number;
  /** The row to retract when correcting. */
  row_id: string;
  /** The op that wrote the row: the server derives the corrective work order's id from it (§48). */
  op_id: string;
}

/** A `checklist_result` row as the checklist shows it. */
function answerOf(row: AppendRow): ChecklistAnswer {
  const f = row.fields;
  return {
    pass: typeof f.pass === "boolean" ? f.pass : null,
    text: typeof f.text === "string" ? f.text : null,
    value: typeof f.value === "number" && Number.isFinite(f.value) ? f.value : null,
    blob_sha: typeof f.blob_sha === "string" && f.blob_sha !== "" ? f.blob_sha : null,
    by: typeof f.by === "string" ? f.by : null,
    at: typeof f.at === "number" ? f.at : 0,
    row_id: row.entity_id,
    op_id: row.op_id,
  };
}

/**
 * The newest answer per item of one work order: rows that are not retracted (a correction's own
 * row counts), newest `at` first, the op clock breaking ties (contracts §24). Every live answer,
 * spent or not: what locks the copy (`checklist_locked`); the checklist shows `checklistAnswers`.
 */
export function latestAnswers(
  rows: Iterable<EntityState>,
  workOrderId: string,
): Map<string, ChecklistAnswer> {
  const best = new Map<string, { answer: ChecklistAnswer; hlc: string }>();
  for (const row of rows) {
    if (row.cls !== "row" || row.retracted_by !== null) continue;
    const f = row.fields;
    if (f.work_order_id !== workOrderId || typeof f.item_id !== "string") continue;
    const at = typeof f.at === "number" ? f.at : 0;
    const current = best.get(f.item_id);
    if (
      current &&
      (current.answer.at > at || (current.answer.at === at && current.hlc > row.hlc))
    ) {
      continue;
    }
    best.set(f.item_id, { hlc: row.hlc, answer: answerOf(row) });
  }
  return new Map([...best].map(([id, v]) => [id, v.answer]));
}

/** What a work order's checklist shows (contracts §53, §59.1). */
export interface ChecklistAnswers {
  /** The counting answer per item: a spent one is left out, so its item reads as unanswered. */
  answers: Map<string, ChecklistAnswer>;
  /** The items visible over those answers. */
  visible: Set<string>;
}

/**
 * The answers that count on a work order (contracts §59.1): `countingAnswers` of `@lkup/sync`, the
 * function the authority's `checklist_incomplete` and the server's out-of-limits rule read — an
 * answer to a conditional item counts only while the item has stayed visible since it was given;
 * once a change of its conditions hid it, the answer is spent and the item is answered again.
 * Items without a condition show their newest answer, as `latestAnswers`. With a `slot`
 * (contracts §62.3) only the answers of that asset of a round are read.
 */
export function checklistAnswers(
  rows: Iterable<EntityState>,
  workOrderId: string,
  items: readonly ChecklistItem[],
  slot?: AnswerSlot,
): ChecklistAnswers {
  const counting = countingAnswers(workOrderId, items, rows, slot);
  const answers = new Map<string, ChecklistAnswer>();
  for (const [itemId, row] of counting.answers) answers.set(itemId, answerOf(row));
  return { answers, visible: counting.visible };
}

/** Whether the answer answers the item in its kind (contracts §38, §53). */
export function isAnswered(item: ChecklistItem, a: ChecklistAnswer | undefined): boolean {
  if (!a) return false;
  switch (item.kind) {
    case "number":
      return a.value !== null;
    case "photo":
      return a.blob_sha !== null;
    case "signature":
      return a.blob_sha !== null && (a.text ?? "").trim() !== "";
    case "section":
      return false;
    case "text":
      return (a.text ?? "").trim() !== "";
    default:
      return a.pass !== null;
  }
}

/**
 * The ids of the items visible after the answers given (contracts §53): the authority's own
 * function over each pass/fail item's verdict. Over `checklistAnswers` (the answers that count,
 * §59.1) the Done sheet agrees with the server's `checklist_incomplete`.
 */
export function visibleItems(
  items: readonly ChecklistItem[],
  answers: ReadonlyMap<string, ChecklistAnswer>,
): Set<string> {
  return visibleItemIds(items, (id) => answers.get(id)?.pass);
}

/** The items that count now: visible and answerable (no section). */
export function countedItems(
  items: readonly ChecklistItem[],
  answers: ReadonlyMap<string, ChecklistAnswer>,
): ChecklistItem[] {
  const visible = visibleItems(items, answers);
  return items.filter((i) => isAnswerableKind(i.kind) && visible.has(i.id));
}

/** Visible items without an answer in their kind (sections and hidden items never count). */
export function unansweredItems(
  items: readonly ChecklistItem[],
  answers: ReadonlyMap<string, ChecklistAnswer>,
): ChecklistItem[] {
  return countedItems(items, answers).filter((item) => !isAnswered(item, answers.get(item.id)));
}

/**
 * The visible required items still without an answer: Done is blocked while there are any
 * (§38); a required item hidden by its `show_if` never blocks (§53).
 */
export function missingRequired(
  items: readonly ChecklistItem[],
  answers: ReadonlyMap<string, ChecklistAnswer>,
): ChecklistItem[] {
  return countedItems(items, answers).filter(
    (item) => item.required === true && !isAnswered(item, answers.get(item.id)),
  );
}
