// Custom fields and the required close fields as pure functions (contracts §41), shared by the
// authority (the invariants of `@lkup/sync`), the server (the export, the demo) and the web app:
// the key a label becomes, whether a value fits a definition's kind, the names of
// `org.settings.required_close_fields` and what "empty" means for each of them when a work order
// is finished.

import {
  CUSTOM_FIELD_KEY_MAX,
  CUSTOM_FIELD_KEY_RE,
  type CUSTOM_FIELD_KINDS,
  CUSTOM_VALUE_TEXT_MAX,
  type CustomValue,
} from "./tables/custom-fields.ts";
import { UlidSchema } from "./zod/common.ts";

export type CustomFieldKind = (typeof CUSTOM_FIELD_KINDS)[number];

/** What the key of a field made from `label` is when the label gives nothing usable. */
export const CUSTOM_FIELD_KEY_FALLBACK = "field";

/**
 * The key a label becomes: lower case, letters and digits kept (accents folded), everything
 * else an underscore, runs collapsed, no underscore at either end, cut to 40 characters;
 * `field` when nothing is left ("Voltage (nominal)" → `voltage_nominal`).
 */
export function customFieldKey(label: string): string {
  const folded = label
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, CUSTOM_FIELD_KEY_MAX)
    .replace(/_+$/g, "");
  return folded === "" ? CUSTOM_FIELD_KEY_FALLBACK : folded;
}

export function isCustomFieldKey(value: unknown): value is string {
  return typeof value === "string" && CUSTOM_FIELD_KEY_RE.test(value);
}

/**
 * Whether `value` fits a field of `kind` (contracts §41 `custom_value_kind`): a string for
 * `text` (at most 2 000 characters), a finite number for `number`, a whole non-negative number of
 * unix ms for `date`, a boolean for `boolean`, one of `options` for `select`. Null fits every
 * kind: the field is simply empty.
 */
export function valueFitsKind(
  kind: string,
  options: readonly string[] | null | undefined,
  value: unknown,
): value is CustomValue {
  if (value === null) return true;
  switch (kind) {
    case "text":
      return typeof value === "string" && value.length <= CUSTOM_VALUE_TEXT_MAX;
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "date":
      return typeof value === "number" && Number.isInteger(value) && value >= 0;
    case "boolean":
      return typeof value === "boolean";
    case "select":
      return typeof value === "string" && (options ?? []).includes(value);
    default:
      return false;
  }
}

/**
 * Whether a value counts as empty when a work order is finished: nothing, a blank text, an
 * unchecked box (a required boolean must be checked, like a required checkbox in a form).
 */
export function closeValueEmpty(kind: string, value: unknown): boolean {
  if (value === null || value === undefined) return true;
  switch (kind) {
    case "boolean":
      return value !== true;
    case "number":
    case "date":
      return typeof value !== "number" || !Number.isFinite(value);
    default:
      return typeof value !== "string" || value.trim() === "";
  }
}

/**
 * The built-in work-order fields `required_close_fields` may name (contracts §41; the three
 * failure codes of contracts §55, none required by default).
 */
export const REQUIRED_CLOSE_BUILTINS = [
  "cause",
  "action",
  "category_id",
  "asset_id",
  "assignee_id",
  "problem_code_id",
  "cause_code_id",
  "action_code_id",
] as const;
export type RequiredCloseBuiltin = (typeof REQUIRED_CLOSE_BUILTINS)[number];

/** `cf:<def id>`: how a work-order custom field is named in `required_close_fields`. */
export const CUSTOM_CLOSE_PREFIX = "cf:";

export function customCloseRef(defId: string): string {
  return `${CUSTOM_CLOSE_PREFIX}${defId}`;
}

export type CloseFieldRef =
  | { kind: "builtin"; field: RequiredCloseBuiltin }
  | { kind: "custom"; def_id: string };

/** What a name of `required_close_fields` points at, or null for an unknown name. */
export function parseCloseRef(name: unknown): CloseFieldRef | null {
  if (typeof name !== "string") return null;
  if ((REQUIRED_CLOSE_BUILTINS as readonly string[]).includes(name)) {
    return { kind: "builtin", field: name as RequiredCloseBuiltin };
  }
  if (name.startsWith(CUSTOM_CLOSE_PREFIX)) {
    const id = name.slice(CUSTOM_CLOSE_PREFIX.length);
    return UlidSchema.safeParse(id).success ? { kind: "custom", def_id: id } : null;
  }
  return null;
}

export function isCloseFieldName(name: unknown): name is string {
  return parseCloseRef(name) !== null;
}

/**
 * The names `org.settings.required_close_fields` holds, the valid ones only, each once, in the
 * settings' order; empty when the org has none.
 */
export function requiredCloseFieldsOf(settings: unknown): string[] {
  if (typeof settings !== "object" || settings === null) return [];
  const raw = (settings as { required_close_fields?: unknown }).required_close_fields;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const name of raw) if (isCloseFieldName(name) && !out.includes(name)) out.push(name);
  return out;
}

/** A definition as the close check reads it (the fields of a `custom_field_def` record). */
export interface CloseFieldDef {
  id: string;
  entity: string;
  kind: string;
  deleted: boolean;
}

/**
 * The names of `required` that have no value on the work order (contracts §41,
 * `close_fields_missing`): a built-in field read from `record` (the row after the patch), a custom
 * field from `customValue(def_id)` — the live value row's `value`, `undefined` for none. A name
 * whose definition is missing, deleted or not a work-order field blocks nothing.
 */
export function missingCloseFields(
  required: readonly string[],
  record: Readonly<Record<string, unknown>>,
  def: (id: string) => CloseFieldDef | undefined,
  customValue: (defId: string) => unknown,
): string[] {
  const missing: string[] = [];
  for (const name of required) {
    const ref = parseCloseRef(name);
    if (!ref) continue;
    if (ref.kind === "builtin") {
      if (closeValueEmpty("text", record[ref.field])) missing.push(name);
      continue;
    }
    const d = def(ref.def_id);
    if (!d || d.deleted || d.entity !== "work_order") continue;
    if (closeValueEmpty(d.kind, customValue(ref.def_id))) missing.push(name);
  }
  return missing;
}

/** The reason the authority answers: `close_fields_missing: cause, cf:<id>`. */
export const CLOSE_FIELDS_MISSING = "close_fields_missing";

export function closeFieldsMissingReason(names: readonly string[]): string {
  return `${CLOSE_FIELDS_MISSING}: ${names.join(", ")}`;
}

/** The names of a `close_fields_missing: …` reason, or null for another reason. */
export function parseCloseFieldsMissing(reason: string): string[] | null {
  const prefix = `${CLOSE_FIELDS_MISSING}: `;
  if (!reason.startsWith(prefix)) return null;
  return reason
    .slice(prefix.length)
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}
