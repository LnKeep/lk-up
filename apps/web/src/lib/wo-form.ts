// The work order form (plan 4.2, 5.10; contracts §20) as pure functions: form values ↔ payload,
// the patch an edit sends (only the changed fields — the UI never sends whole forms, STATUS
// gotcha), the checks before the schema, and the due date as the end of the chosen day in the
// site's timezone.

import {
  PRIORITIES,
  type Priority,
  parsePayload,
  type RequireScan,
  requireScanOf,
  WO_TYPES,
  type WoType,
} from "@lkup/schema";
import { dateInZone, endOfDayMs, safeZone } from "@lkup/schema/report-data";
import type { Payload } from "@lkup/sync";
import { estimateOf, estimateText, parseEstimate } from "./timer.ts";

/** What the inputs hold: strings for text and picks (`""` = none), the due date as `YYYY-MM-DD`. */
export interface WoFormValues {
  title: string;
  description: string;
  asset_id: string;
  site_id: string;
  type: WoType;
  priority: Priority;
  assignee_id: string;
  due_date: string;
  /** A work-order category (contracts §28); `""` = none. */
  category_id: string;
  /**
   * A procedure of the library (contracts §53); `""` = none. Only a create sets it (with the copy
   * as `checklist_snapshot`); an existing work order attaches one from its page.
   */
  procedure_id: string;
  /** How long the work should take (contracts §64): `h:mm` or minutes; `""` = none. */
  estimate: string;
  /** The team (contracts §69.2): a live team of the organization or of the site; `""` = none. */
  team_id: string;
  /**
   * The skills the work needs (contracts §87.1): skill ids joined by commas (`skillsText`), `""` =
   * none; the payload's `required_skill_ids` list.
   */
  required_skills: string;
  /** The label scan it asks for (contracts §89.2); managers and up set it. */
  require_scan: RequireScan;
}

export const TITLE_MAX = 200;
export const DESCRIPTION_MAX = 20_000;

export function emptyWoForm(siteId = ""): WoFormValues {
  return {
    title: "",
    description: "",
    asset_id: "",
    site_id: siteId,
    type: "corrective",
    priority: "medium",
    assignee_id: "",
    due_date: "",
    category_id: "",
    procedure_id: "",
    estimate: "",
    team_id: "",
    required_skills: "",
    require_scan: "none",
  };
}

function isWoType(value: unknown): value is WoType {
  return typeof value === "string" && (WO_TYPES as readonly string[]).includes(value);
}

function isPriorityValue(value: unknown): value is Priority {
  return typeof value === "string" && (PRIORITIES as readonly string[]).includes(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// ----- the due date in the site's timezone -----

// Moved to @lkup/schema (contracts §91.3: the server reads the same calendar); kept here by name.
export { dateInZone, endOfDayMs, safeZone };

// ----- form ↔ payload -----

/** The form prefilled from a work order's fields (`/work-orders/:id/edit`). */
export function formFromRecord(
  fields: Readonly<Record<string, unknown>>,
  timeZone: string,
): WoFormValues {
  const due = fields.due_at;
  return {
    title: text(fields.title),
    description: text(fields.description),
    asset_id: text(fields.asset_id),
    site_id: text(fields.site_id),
    type: isWoType(fields.type) ? fields.type : "corrective",
    priority: isPriorityValue(fields.priority) ? fields.priority : "medium",
    assignee_id: text(fields.assignee_id),
    due_date: typeof due === "number" && Number.isFinite(due) ? dateInZone(due, timeZone) : "",
    category_id: text(fields.category_id),
    procedure_id: text(fields.procedure_id),
    estimate: estimateText(estimateOf(fields)),
    team_id: text(fields.team_id),
    required_skills: skillIdsText(fields.required_skill_ids),
    require_scan: requireScanOf(fields.require_scan),
  };
}

/** A record's `required_skill_ids` in the form's encoding (ids joined by commas). */
function skillIdsText(value: unknown): string {
  if (!Array.isArray(value)) return "";
  const ids: string[] = [];
  for (const id of value) if (typeof id === "string" && !ids.includes(id)) ids.push(id);
  return ids.join(",");
}

type FieldValue = string | number | string[] | null;

/** One form value as the payload holds it: trimmed text, `""` → null for the optional ones. */
function payloadValue(key: keyof WoFormValues, values: WoFormValues, timeZone: string): FieldValue {
  switch (key) {
    case "title":
      return values.title.trim();
    case "description": {
      const v = values.description.trim();
      return v === "" ? null : v;
    }
    case "due_date":
      return values.due_date === "" ? null : endOfDayMs(values.due_date, timeZone);
    case "estimate":
      return parseEstimate(values.estimate) ?? null;
    case "required_skills": {
      const ids = values.required_skills
        .split(",")
        .map((id) => id.trim())
        .filter((id, i, all) => id !== "" && all.indexOf(id) === i);
      return ids.length > 0 ? ids : null;
    }
    case "asset_id":
    case "assignee_id":
    case "category_id":
    case "procedure_id":
    case "team_id":
      return values[key] === "" ? null : values[key];
    case "require_scan":
      // A create leaves `none` out (the default); an edit sends it as it is (see `patchFor`).
      return values.require_scan === "none" ? null : values.require_scan;
    default:
      return values[key];
  }
}

/** Form key → payload column. */
const COLUMN: Record<keyof WoFormValues, string> = {
  title: "title",
  description: "description",
  asset_id: "asset_id",
  site_id: "site_id",
  type: "type",
  priority: "priority",
  assignee_id: "assignee_id",
  due_date: "due_at",
  category_id: "category_id",
  procedure_id: "procedure_id",
  estimate: "estimate_min",
  team_id: "team_id",
  required_skills: "required_skill_ids",
  require_scan: "require_scan",
};

const FORM_KEYS = Object.keys(COLUMN) as Array<keyof WoFormValues>;

/**
 * The `work_order` create payload: `status: "open"` and every filled field; empty optional ones
 * are left out rather than sent as null.
 */
export function createPayload(values: WoFormValues, timeZone: string): Payload {
  const payload: Payload = { status: "open" };
  for (const key of FORM_KEYS) {
    const value = payloadValue(key, values, timeZone);
    if (value !== null) payload[COLUMN[key]] = value;
  }
  return payload;
}

/** What a form value compares as: text trimmed, so a stray space is not an edit. */
function comparable(key: keyof WoFormValues, values: WoFormValues): string {
  const v = values[key];
  if (key === "estimate") return String(parseEstimate(v) ?? "");
  return key === "title" || key === "description" ? v.trim() : v;
}

/**
 * The update an edit sends: only the fields whose value changed between `before` (the record
 * as the form was opened) and `after`. An untouched due date keeps its exact instant even when
 * it is not the end of a day. Empty = nothing to write.
 */
export function patchFor(before: WoFormValues, after: WoFormValues, timeZone: string): Payload {
  const patch: Payload = {};
  for (const key of FORM_KEYS) {
    if (comparable(key, before) === comparable(key, after)) continue;
    // Contracts §89.2: `none` is a value, never null (the column is NOT NULL).
    patch[COLUMN[key]] =
      key === "require_scan" ? after.require_scan : payloadValue(key, after, timeZone);
  }
  return patch;
}

// ----- checks -----

/** A syntactically valid id for validating a create before `localWrite` assigns the real one. */
const PLACEHOLDER_ID = "00000000000000000000000000";

export type WoFormProblem =
  | "title_required"
  | "title_too_long"
  | "description_too_long"
  | "site_required"
  | "due_invalid"
  | "estimate_invalid";

export type WoFormErrors = Partial<Record<keyof WoFormValues, WoFormProblem>>;

/** The checks the form runs before the schema, per field (wording lives in the page). */
export function checkWoForm(values: WoFormValues): WoFormErrors {
  const errors: WoFormErrors = {};
  const title = values.title.trim();
  if (title === "") errors.title = "title_required";
  else if (title.length > TITLE_MAX) errors.title = "title_too_long";
  if (values.description.trim().length > DESCRIPTION_MAX) {
    errors.description = "description_too_long";
  }
  if (values.site_id === "") errors.site_id = "site_required";
  if (values.due_date !== "" && endOfDayMs(values.due_date, "UTC") === null) {
    errors.due_date = "due_invalid";
  }
  if (parseEstimate(values.estimate) === undefined) errors.estimate = "estimate_invalid";
  return errors;
}

/**
 * The same schema the authority validates with (`WorkOrderInsertSchema` /
 * `WorkOrderUpdateSchema`), with the stamps `localWrite` fills; null when the payload passes,
 * else the reason.
 */
export function schemaProblem(kind: "create" | "update", payload: Payload): string | null {
  const now = Date.now();
  const subject =
    kind === "create"
      ? { id: PLACEHOLDER_ID, created_at: now, updated_at: now, ...payload }
      : { ...payload, updated_at: now };
  const result = parsePayload("work_order", kind, subject);
  return result.ok ? null : result.reason;
}
