// Retry with fields (plan 5.10; contracts §20): the Needs attention editor as a form over the
// refused op's payload. The input of each field is read from the entity's payload schema
// (`PAYLOAD_SCHEMAS` of `@lkup/schema`, Zod 4): enum → select, boolean → checkbox, number →
// number, `*_at` → date-time, `*_id` with a foreign key → a pick from the replica, long text →
// textarea. The refusal reason is parsed to name the field it is about. Pure; the component is
// `components/RetryForm.tsx`.

import {
  foreignKeysOf,
  isRoleSwitch,
  isSyncedEntity,
  type OpKind,
  PAYLOAD_SCHEMAS,
  parseCloseFieldsMissing,
  parsePayload,
  type RoleSwitch,
  type SyncedEntityName,
  unitPriceFits,
} from "@lkup/schema";
import type { Payload } from "@lkup/sync";

/** The slice of a Zod 4 schema this module reads (the web app does not depend on zod itself). */
interface SchemaNode {
  _zod: {
    def: {
      type: string;
      innerType?: SchemaNode;
      shape?: Record<string, SchemaNode>;
      defaultValue?: unknown;
    };
  };
  shape?: Record<string, SchemaNode>;
  options?: readonly unknown[];
  maxLength?: number | null;
  isInt?: boolean;
}

export type FieldInput =
  | { kind: "enum"; options: readonly string[] }
  | { kind: "boolean" }
  | { kind: "number"; integer: boolean }
  | { kind: "datetime" }
  | { kind: "ref"; target: SyncedEntityName }
  | { kind: "text"; maxLength: number | null }
  | { kind: "textarea"; maxLength: number | null }
  | { kind: "json"; list?: boolean }
  /** A custom field's value (contracts §41): text, a number, true / false, or empty. */
  | { kind: "scalar" };

export interface FieldSpec {
  name: string;
  input: FieldInput;
  /** The schema accepts null. */
  nullable: boolean;
  /** The schema accepts the field missing. */
  optional: boolean;
  /** What the column holds when a create leaves it out (`status` → `open`); undefined if none. */
  defaultValue?: unknown;
}

/** Longer than this is a textarea (ShortText is 200). */
const TEXTAREA_OVER = 200;

/**
 * Columns never edited in the form: the row id, the stamps `localWrite` fills afresh, the
 * retract target and the op metadata. They travel with the payload unchanged (or are dropped
 * when a resend gets them new, see `carriedPayload`).
 */
const HIDDEN = new Set(["id", "created_at", "updated_at", "by", "at", "retracts", "deleted_at"]);

export function isHiddenField(name: string): boolean {
  return HIDDEN.has(name) || name.startsWith("_");
}

function unwrap(node: SchemaNode): {
  base: SchemaNode;
  nullable: boolean;
  optional: boolean;
  defaultValue?: unknown;
} {
  let current = node;
  let nullable = false;
  let optional = false;
  let defaultValue: unknown;
  for (let i = 0; i < 8; i++) {
    const { type, innerType } = current._zod.def;
    if (!innerType) break;
    if (type === "nullable") nullable = true;
    else if (type === "optional") optional = true;
    else if (type === "default") {
      optional = true;
      defaultValue = current._zod.def.defaultValue;
    } else break;
    current = innerType;
  }
  return { base: current, nullable, optional, defaultValue };
}

function inputOf(entity: SyncedEntityName, name: string, base: SchemaNode): FieldInput | null {
  const type = base._zod.def.type;
  if (entity === "custom_field_value" && name === "value") return { kind: "scalar" };
  const target = foreignKeysOf(entity).find((fk) => fk.column === name);
  if (target && isSyncedEntity(target.entity) && type === "string") {
    return { kind: "ref", target: target.entity };
  }
  switch (type) {
    case "enum":
      return {
        kind: "enum",
        options: (base.options ?? []).filter((o): o is string => typeof o === "string"),
      };
    case "boolean":
      return { kind: "boolean" };
    case "number":
      // Unix ms stamps are integers named `*_at`; `unit_cost_at` (a price) is neither.
      if (name.endsWith("_at") && base.isInt === true) return { kind: "datetime" };
      return { kind: "number", integer: base.isInt === true };
    case "string": {
      const max = typeof base.maxLength === "number" ? base.maxLength : null;
      return max !== null && max > TEXTAREA_OVER
        ? { kind: "textarea", maxLength: max }
        : { kind: "text", maxLength: max };
    }
    case "record":
    case "object":
      return { kind: "json" };
    case "array":
      // A list of ids (`helper_ids`, contracts §40): edited as JSON, an array expected.
      return { kind: "json", list: true };
    default:
      // `null` (an append's `retracts`), unions and the like: not offered as an input.
      return null;
  }
}

function shapeOf(schema: SchemaNode | undefined): Record<string, SchemaNode> | null {
  if (!schema) return null;
  return schema.shape ?? schema._zod.def.shape ?? null;
}

/**
 * The editable fields of `entity`'s payload for `kind`, in schema order; null when the entity
 * or kind has no schema (the JSON editor is the only way then).
 */
export function fieldSpecs(entity: string, kind: OpKind): FieldSpec[] | null {
  if (!isSyncedEntity(entity)) return null;
  const shape = shapeOf(PAYLOAD_SCHEMAS[entity][kind] as SchemaNode | undefined);
  if (!shape) return null;
  // Defaults are create-time only (update schemas carry none, so a patch never fills them in);
  // "Now: …" for a column the replica lacks still shows what a create would have put there.
  const createShape =
    kind === "update"
      ? shapeOf(
          (PAYLOAD_SCHEMAS[entity] as Record<string, unknown>).create as SchemaNode | undefined,
        )
      : null;
  const specs: FieldSpec[] = [];
  for (const [name, node] of Object.entries(shape)) {
    if (isHiddenField(name)) continue;
    const unwrapped = unwrap(node);
    const { base, nullable, optional } = unwrapped;
    const createNode = createShape?.[name];
    const defaultValue =
      unwrapped.defaultValue ?? (createNode ? unwrap(createNode).defaultValue : undefined);
    const input = inputOf(entity, name, base);
    if (!input) continue;
    specs.push(
      defaultValue === undefined
        ? { name, input, nullable, optional }
        : { name, input, nullable, optional, defaultValue },
    );
  }
  return specs;
}

// ----- values ↔ inputs -----

/** What an input holds: text for everything, a boolean for a checkbox. */
export type InputValue = string | boolean;

const pad = (n: number) => String(n).padStart(2, "0");

/** `YYYY-MM-DDTHH:mm` in the device's local time (what `<input type="datetime-local">` holds). */
export function toLocalDateTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

export function fromLocalDateTime(value: string): number | null {
  const m = LOCAL_DATE_TIME.exec(value);
  if (!m) return null;
  const d = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6] ?? 0),
  );
  const ms = d.getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** The input's value for a payload value. */
export function toInput(spec: FieldSpec, value: unknown): InputValue {
  if (spec.input.kind === "boolean") return value === true;
  if (value === null || value === undefined) return "";
  switch (spec.input.kind) {
    case "datetime":
      return typeof value === "number" && Number.isFinite(value) ? toLocalDateTime(value) : "";
    case "json":
      return JSON.stringify(value, null, 2);
    case "scalar":
      return typeof value === "string" ? value : JSON.stringify(value);
    default:
      return typeof value === "string" ? value : String(value);
  }
}

export type InputProblem = "number" | "integer" | "decimals" | "datetime" | "json";

/** The unit prices (contracts §67.1): up to four decimal places, as typed, never rounded. */
const UNIT_PRICE_FIELDS: ReadonlySet<string> = new Set(["unit_cost", "unit_cost_at"]);

export type FromInput = { ok: true; value: unknown } | { ok: false; problem: InputProblem };

/**
 * The payload value for an input: empty → null when the schema allows it (else the empty string,
 * which the schema then refuses with its own message).
 */
export function fromInput(spec: FieldSpec, input: InputValue): FromInput {
  if (spec.input.kind === "boolean") return { ok: true, value: input === true };
  const text = typeof input === "string" ? input : "";
  const textual = ["text", "textarea", "enum", "ref"].includes(spec.input.kind);
  if (text.trim() === "") return { ok: true, value: spec.nullable || !textual ? null : text };
  switch (spec.input.kind) {
    case "number": {
      const n = Number(text.trim());
      if (!Number.isFinite(n)) return { ok: false, problem: "number" };
      if (spec.input.integer && !Number.isInteger(n)) return { ok: false, problem: "integer" };
      if (UNIT_PRICE_FIELDS.has(spec.name) && !unitPriceFits(n)) {
        return { ok: false, problem: "decimals" };
      }
      return { ok: true, value: n };
    }
    case "datetime": {
      const ms = fromLocalDateTime(text.trim());
      return ms === null ? { ok: false, problem: "datetime" } : { ok: true, value: ms };
    }
    case "json": {
      try {
        const parsed: unknown = JSON.parse(text);
        const wantList = spec.input.list === true;
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) !== wantList) {
          return { ok: false, problem: "json" };
        }
        return { ok: true, value: parsed };
      } catch {
        return { ok: false, problem: "json" };
      }
    }
    case "scalar": {
      // `true`, `false` and numbers as themselves; anything else is the text.
      const trimmed = text.trim();
      if (trimmed === "true" || trimmed === "false") return { ok: true, value: trimmed === "true" };
      const n = Number(trimmed);
      if (trimmed !== "" && Number.isFinite(n) && /^-?\d+(\.\d+)?$/.test(trimmed))
        return { ok: true, value: n };
      return { ok: true, value: text };
    }
    default:
      return { ok: true, value: text };
  }
}

// ----- the payload the form starts from and sends -----

/**
 * The part of a refused payload the form carries without showing: the row stamps a resend keeps
 * (`created_at`, `by`), the retract target, `_extra`. `updated_at`/`at` are dropped (the resend
 * is stamped afresh) and so is the op metadata (`_base`, `_counter`).
 */
export function carriedPayload(payload: Payload): Payload {
  const out: Payload = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k === "updated_at" || k === "at") continue;
    if (k.startsWith("_") && k !== "_extra") continue;
    if (isHiddenField(k)) out[k] = v;
  }
  return out;
}

/** Field names of the payload the form shows first: the ones the refused op carried. */
export function shownFields(specs: readonly FieldSpec[], payload: Payload): string[] {
  return specs.filter((s) => Object.hasOwn(payload, s.name)).map((s) => s.name);
}

/**
 * The payload the retry sends: the carried part, then each shown field — its original value
 * when untouched (an exact instant stays exact), else the input converted. Problems per field.
 */
export function buildPayload(
  specs: readonly FieldSpec[],
  original: Payload,
  shown: readonly string[],
  inputs: Readonly<Record<string, InputValue>>,
  touched: ReadonlySet<string>,
): { payload: Payload; problems: Record<string, InputProblem> } {
  const payload = carriedPayload(original);
  const problems: Record<string, InputProblem> = {};
  for (const name of shown) {
    const spec = specs.find((s) => s.name === name);
    if (!spec) continue;
    if (!touched.has(name) && Object.hasOwn(original, name)) {
      payload[name] = original[name];
      continue;
    }
    const converted = fromInput(spec, inputs[name] ?? "");
    if (converted.ok) payload[name] = converted.value;
    else problems[name] = converted.problem;
  }
  return { payload, problems };
}

/** One schema problem, by field when the issue names one; `code` is Zod's issue code. */
export interface SchemaIssue {
  field: string | null;
  code: string;
  message: string;
}

/**
 * Validates the payload with the entity's schema the way the authority does: the row id and the
 * stamps `localWrite` fills are added first (`validatePayload` in `@lkup/sync`).
 */
export function validateRetry(
  entity: string,
  kind: OpKind,
  entityId: string,
  payload: Payload,
  personId: string | null,
  now: number,
): SchemaIssue[] {
  if (!isSyncedEntity(entity)) return [];
  const fields: Payload = {};
  for (const [k, v] of Object.entries(payload))
    if (!k.startsWith("_") || k === "_extra") fields[k] = v;
  let subject: Payload;
  switch (kind) {
    case "create":
      subject = { id: entityId, created_at: now, updated_at: now, ...fields };
      break;
    case "append":
    case "retract":
      subject = { id: entityId, by: personId ?? "", at: now, ...fields };
      break;
    case "update":
      subject = { ...fields, updated_at: now };
      break;
    default:
      subject = fields;
  }
  const result = parsePayload(entity, kind, subject);
  if (result.ok) return [];
  const issues = result.issues ?? [];
  if (issues.length === 0) return [{ field: null, code: "custom", message: result.reason }];
  return issues.map((issue) => {
    const head = issue.path[0];
    return {
      field: typeof head === "string" ? head : null,
      code: String(issue.code),
      message: issue.message,
    };
  });
}

// ----- the refusal reason -----

export type ReasonInfo =
  | { kind: "stale_write"; field: string }
  | { kind: "transition"; from: string; to: string }
  | { kind: "hold_reason_required" }
  | { kind: "fk_missing"; field: string }
  | { kind: "invalid_payload"; field: string | null; message: string }
  | { kind: "field_not_allowed"; field: string }
  | { kind: "permission"; fields: string[] }
  | { kind: "not_found" }
  | { kind: "already_exists" }
  | { kind: "create_status" }
  // Components (contracts §37): the serial is taken; the position holds another component; the
  // status and the position do not go together.
  | { kind: "duplicate_serial" }
  | { kind: "position_occupied" }
  | { kind: "position_invalid" }
  // Custom fields (contracts §41): a key or a value already taken; a value that does not fit its
  // field; the fields a work order needs before it is finished.
  | { kind: "duplicate_key" }
  | { kind: "duplicate_value" }
  | { kind: "custom_value_kind" }
  | { kind: "custom_value_entity" }
  | { kind: "custom_value_site_mismatch" }
  | { kind: "custom_field_options" }
  | { kind: "custom_field_required_scope" }
  // contracts §65: on_report / required on a field that is not a request's; a request's category
  // that does not sort work orders
  | { kind: "custom_field_request_scope" }
  | { kind: "category_scope" }
  | { kind: "close_fields_missing"; names: string[] }
  // contracts §46: what still hangs on the record, or which parent is gone
  | { kind: "delete_has_children"; what: string }
  | { kind: "delete_in_use"; what: string }
  | { kind: "parent_deleted"; entity: string }
  // contracts §53: the work order's checklist was answered (or finished) before its new copy
  | { kind: "checklist_locked" }
  // contracts §58.2: a procedure of another site (a 0.13 server also refused a procedure's own
  // move with it)
  | { kind: "procedure_site" }
  // contracts §59.2: a procedure that PM schedules or open work orders use does not move
  | { kind: "procedure_in_use" }
  // contracts §58.3: an active meter schedule follows the meter; a meter schedule (switched on)
  // names a meter that is gone, no longer a counter or on another asset (§54)
  | { kind: "meter_in_use" }
  | { kind: "pm_meter_invalid" }
  // contracts §64: another timer of the person runs; the pair's row exists; a start ahead of
  // the clock; a stop of a run already stopped (dropped quietly, worded all the same)
  | { kind: "timer_running" }
  | { kind: "timer_duplicate" }
  | { kind: "timer_in_future" }
  | { kind: "timer_not_running" }
  // contracts §62: a round's asset on another site, the main one or listed twice; more than 50;
  // the list of a finished work order; an answer for an asset the round does not list; a
  // schedule's extra assets that are gone, on another site or the main one
  | { kind: "round_asset_invalid"; why: string }
  // contracts §168.2: another person held the work order when a Take of it arrived
  | { kind: "already_taken" }
  | { kind: "round_assets_max" }
  | { kind: "round_locked" }
  | { kind: "checklist_asset_unknown" }
  | { kind: "pm_assets_invalid" }
  // contracts §98: what a schedule absorbs — not a shorter calendar schedule of its asset, or a cycle
  | { kind: "pm_absorb_invalid" }
  | { kind: "pm_absorb_cycle" }
  // contracts §82: imported history without its external ref; an external ref another live work
  // order of the site holds
  | { kind: "import_status_needs_ref" }
  | { kind: "external_ref_taken" }
  // contracts §97.1: a work order link the authority refused (`wo_link_cycle`, `wo_link_taken`, …)
  | { kind: "wo_link"; code: string }
  // contracts §122.8: a GL code or a budget the authority refused
  | { kind: "gl_budget"; code: GlBudgetCode }
  // contracts §108: electronic records mode — a change without its reason, a signature without
  // (or with a used or late) password confirmation
  | { kind: "electronic_records"; code: ElectronicRecordsCode }
  // contracts §118: the person's custom role took the capability away (`role_switch_off: <key>: …`,
  // sometimes wrapped by a nested rule: «manager may not append files of this purchase order: …»)
  | { kind: "role_switch_off"; key: RoleSwitch }
  // contracts §127.6, §127.8: a membership or a person the people rules refuse
  | { kind: "people_rule"; code: PeopleRuleCode }
  | { kind: "other" };

/** The refusals of the people rules (contracts §127.6, §127.8), as the authority spells them. */
export type PeopleRuleCode =
  | "membership_exists"
  | "membership_fixed"
  | "self_membership"
  | "self_remove";

/** The refusals of GL codes and budgets (contracts §122.8), as the authority spells them. */
export type GlBudgetCode =
  | "gl_code_taken"
  | "gl_code_scope_fixed"
  | "gl_code_out_of_scope"
  | "budget_duplicate"
  | "budget_key_fixed";

/** The refusals of electronic records mode (contracts §108.3–108.4). */
export type ElectronicRecordsCode =
  | "reason_required"
  | "signature_password_required"
  | "signature_proof_expired"
  | "signature_proof_used";

const PERMISSION = [
  / may not /,
  / may only /,
  /^only admin may /,
  /outside the actor's sites/,
  / cannot read the /,
  /is server-only/,
  /^cannot move a row/,
  /parent row not found/,
];

/** What the server's refusal reason is about (the reasons of `@lkup/sync` and the matrix). */
export function parseReason(reason: string): ReasonInfo {
  const r = reason.trim();
  let m = /^stale_write: (\w+)$/.exec(r);
  if (m?.[1]) return { kind: "stale_write", field: m[1] };
  m = /^transition (\w+) -> (\w+) is not allowed$/.exec(r);
  if (m?.[1] && m[2]) return { kind: "transition", from: m[1], to: m[2] };
  if (r === "hold_reason is required for on_hold") return { kind: "hold_reason_required" };
  m = /^fk_missing: (\w+)$/.exec(r);
  if (m?.[1]) return { kind: "fk_missing", field: m[1] };
  m = /^field_not_allowed: (\w+)$/.exec(r);
  if (m?.[1]) return { kind: "field_not_allowed", field: m[1] };
  m = /^invalid \w+ payload for \w+(?: at ([\w.]+))?: (.*)$/.exec(r);
  if (m) {
    const field = m[1] ? (m[1].split(".")[0] ?? null) : null;
    return { kind: "invalid_payload", field, message: m[2] ?? "" };
  }
  if (r === "not_found") return { kind: "not_found" };
  if (r === "already_exists") return { kind: "already_exists" };
  if (r === "create_status_must_be_open") return { kind: "create_status" };
  if (r === "duplicate_serial") return { kind: "duplicate_serial" };
  if (r === "position_occupied") return { kind: "position_occupied" };
  if (r === "position_invalid") return { kind: "position_invalid" };
  for (const plain of [
    "duplicate_key",
    "duplicate_value",
    "custom_value_kind",
    "custom_value_entity",
    "custom_value_site_mismatch",
    "custom_field_options",
    "custom_field_required_scope",
    "custom_field_request_scope",
    "category_scope",
    "checklist_locked",
    "procedure_site",
    "procedure_in_use",
    "meter_in_use",
    "pm_meter_invalid",
    "timer_running",
    "timer_duplicate",
    "timer_in_future",
    "timer_not_running",
    "round_assets_max",
    "round_locked",
    "checklist_asset_unknown",
    "pm_assets_invalid",
    "import_status_needs_ref",
    "external_ref_taken",
    "already_taken",
  ] as const) {
    if (r === plain) return { kind: plain };
  }
  // contracts §98 (beside the list: one union of more than 25 kinds is too wide for the checker)
  if (r === "pm_absorb_invalid") return { kind: "pm_absorb_invalid" };
  if (r === "pm_absorb_cycle") return { kind: "pm_absorb_cycle" };
  const missing = parseCloseFieldsMissing(r);
  if (missing) return { kind: "close_fields_missing", names: missing };
  m = /^round_asset_invalid: (\w+)$/.exec(r);
  if (m?.[1]) return { kind: "round_asset_invalid", why: m[1] };
  m = /^delete_has_children: (\w+)$/.exec(r);
  if (m?.[1]) return { kind: "delete_has_children", what: m[1] };
  m = /^delete_in_use: (\w+)$/.exec(r);
  if (m?.[1]) return { kind: "delete_in_use", what: m[1] };
  m = /^parent_deleted: (\w+)$/.exec(r);
  if (m?.[1]) return { kind: "parent_deleted", entity: m[1] };
  // contracts §108: the code, then words for old phones after a colon
  m =
    /^(reason_required|signature_password_required|signature_proof_expired|signature_proof_used)(?::|$)/.exec(
      r,
    );
  if (m?.[1]) return { kind: "electronic_records", code: m[1] as ElectronicRecordsCode };
  m = /^(wo_link_[a-z_]+)$/.exec(r);
  if (m?.[1]) return { kind: "wo_link", code: m[1] };
  m =
    /^(gl_code_taken|gl_code_scope_fixed|gl_code_out_of_scope|budget_duplicate|budget_key_fixed)$/.exec(
      r,
    );
  if (m?.[1]) return { kind: "gl_budget", code: m[1] as GlBudgetCode };
  // contracts §127.6, §127.8: the code, then the words of the server after a colon
  m = /^(membership_exists|membership_fixed|self_membership|self_remove)(?::|$)/.exec(r);
  if (m?.[1]) return { kind: "people_rule", code: m[1] as PeopleRuleCode };
  // contracts §118.6: before the permission patterns — the sentence holds « may not » too, and an old
  // phone reads it as a permission refusal; a new one names the switch. A nested rule wraps it.
  m = /(?:^|: )role_switch_off: (\w+)(?::|$)/.exec(r);
  if (m?.[1] && isRoleSwitch(m[1])) return { kind: "role_switch_off", key: m[1] };
  if (PERMISSION.some((p) => p.test(r))) {
    const fields: string[] = [];
    const change = /may not change (?:own )?(.+?)(?: on a [\w ]+)?$/.exec(r);
    if (change?.[1]) fields.push(...change[1].split(", ").map((f) => f.trim()));
    if (/^cannot move a row to a site/.test(r)) fields.push("site_id");
    return { kind: "permission", fields };
  }
  return { kind: "other" };
}

/** The payload fields a reason is about (highlighted in the form). */
export function reasonFields(info: ReasonInfo): string[] {
  switch (info.kind) {
    case "stale_write":
    case "fk_missing":
    case "field_not_allowed":
      return [info.field];
    case "transition":
    case "create_status":
      return ["status"];
    case "hold_reason_required":
      return ["hold_reason"];
    case "duplicate_serial":
      return ["serial"];
    case "position_occupied":
    case "position_invalid":
      return ["position_id"];
    case "duplicate_key":
      return ["key"];
    case "duplicate_value":
    case "custom_value_entity":
      return ["def_id"];
    case "custom_value_kind":
      return ["value"];
    case "custom_value_site_mismatch":
      return ["site_id"];
    case "custom_field_options":
      return ["options"];
    case "custom_field_required_scope":
      return ["required_on_close"];
    case "custom_field_request_scope":
      return ["on_report", "required"];
    case "category_scope":
      return ["category_id"];
    case "checklist_locked":
      return ["checklist_snapshot"];
    case "procedure_site":
      // the work order's or schedule's procedure or site; a procedure's own site
      return ["procedure_id", "site_id"];
    case "procedure_in_use":
      return ["site_id"];
    case "meter_in_use":
      return ["kind", "asset_id"];
    case "pm_meter_invalid":
      return ["meter_id"];
    case "pm_absorb_invalid":
    case "pm_absorb_cycle":
      return ["absorbs_ids"];
    case "timer_running":
    case "timer_in_future":
    case "timer_not_running":
      return ["started_at"];
    case "import_status_needs_ref":
      return ["status", "external_ref"];
    case "external_ref_taken":
      return ["external_ref"];
    case "already_taken":
      return ["assignee_id"];
    case "close_fields_missing":
      // The built-in fields sit on the work order; the custom ones are rows of their own.
      return info.names.filter((n) => !n.startsWith("cf:"));
    case "invalid_payload":
      return info.field ? [info.field] : [];
    case "permission":
      return info.fields;
    case "role_switch_off":
      // Close and Reopen are a status move; the form's status field is what the role does not allow.
      return info.key === "close_work_orders" || info.key === "reopen_work_orders"
        ? ["status"]
        : [];
    default:
      return [];
  }
}
