// GL code and budget invariants (contracts §122.8), checked on the authority only (plan 5.2):
// - 122.1 a GL code's key (trimmed, lower-case) is unique within reach — no two equal keys where
//   either is org-wide or both are of one site, an inactive one counting (`gl_code_taken`); its
//   scope never changes (`gl_code_scope_fixed`);
// - 122.2 a category, a purchase order line, an additional cost and a budget name a code that is
//   org-wide or of their own scope — a category's scope is the organization, so org-wide codes only
//   (`gl_code_out_of_scope`); a code that does not exist is the foreign-key invariant's
//   (`fk_missing: gl_code_id`) and an **inactive** one is accepted: an offline pick never bounces a
//   cost;
// - 122.4 one live budget row per site, year and code (`budget_duplicate`: two managers offline,
//   the second goes to Needs attention), and the three keys never change (`budget_key_fixed`).

import { entityFields } from "../op.ts";
import type { Invariant, InvariantCtx, StateScan } from "../policy.ts";
import type { EntityState } from "../state.ts";

type Fields = Readonly<Record<string, unknown>>;

export const GL_CODE_TAKEN = "gl_code_taken";
export const GL_CODE_SCOPE_FIXED = "gl_code_scope_fixed";
export const GL_CODE_OUT_OF_SCOPE = "gl_code_out_of_scope";
export const BUDGET_DUPLICATE = "budget_duplicate";
export const BUDGET_KEY_FIXED = "budget_key_fixed";

const scopeOf = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** The op's record after it: the current fields with the op's on top. */
function merged(op: Parameters<Invariant>[0]["op"], current: EntityState | undefined): Fields {
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  return { ...now, ...entityFields(op.payload) };
}

/** Whether an update writes `key` with a value other than the one the record has. */
function changes(
  op: Parameters<Invariant>[0]["op"],
  current: EntityState | undefined,
  key: string,
): boolean {
  const patch = entityFields(op.payload);
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  return key in patch && (patch[key] ?? null) !== (now[key] ?? null);
}

/** How two GL codes compare: trimmed, any case. */
export function glCodeKey(code: unknown): string | null {
  return typeof code === "string" && code.trim() !== "" ? code.trim().toLowerCase() : null;
}

/**
 * Whether a live GL code other than `exceptId` holds `code` within reach of scope `siteId` (null =
 * the whole organization): the keys are equal and either code is org-wide or both are of one site.
 * An inactive code counts; a deleted one (no path deletes a code) frees its key.
 */
export function glCodeTaken(
  scan: StateScan,
  code: unknown,
  siteId: string | null,
  exceptId: string,
): boolean {
  const key = glCodeKey(code);
  if (key === null) return false;
  for (const s of scan("gl_code")) {
    if (s.cls !== "editable" || s.entity_id === exceptId || s.fields.deleted_at != null) continue;
    const other = scopeOf(s.fields.site_id);
    if (siteId !== null && other !== null && other !== siteId) continue;
    if (glCodeKey(s.fields.code) === key) return true;
  }
  return false;
}

/**
 * A create, or an update writing `code`, that would leave two codes of one key within reach of each
 * other is refused `gl_code_taken` (contracts §122.1) — the new code's scope against every other
 * live code, an inactive one included.
 */
export const glCodeInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (op.kind === "update" && !("code" in fields)) return null;
  const record = merged(op, current);
  if (record.deleted_at != null) return null;
  return glCodeTaken(scan, record.code, scopeOf(record.site_id), op.entity_id)
    ? GL_CODE_TAKEN
    : null;
};

/**
 * A code's scope is fixed (contracts §122.1): an update writing another `site_id` (or the
 * organization, null) is refused `gl_code_scope_fixed`; the same value again passes (a form resend).
 * Costs already coded keep valid by it: moving a code between sites would orphan the rows of the
 * sites it left.
 */
export const glCodeScopeFixedInvariant: Invariant = ({ op, current }) => {
  if (op.kind !== "update") return null;
  return changes(op, current, "site_id") ? GL_CODE_SCOPE_FIXED : null;
};

/**
 * Whether GL code `glId` may be named by a record of scope `scope` (contracts §122.8): the code
 * exists and is org-wide or of that very site; a category's scope is null — org-wide codes only.
 * Whether it is active does not matter. False for a code not in state (the foreign-key invariant
 * names that). The web's forms ask the same question.
 */
export function glCodeInScope(
  lookup: InvariantCtx["lookup"],
  glId: unknown,
  scope: unknown,
): boolean {
  if (typeof glId !== "string") return false;
  const code = lookup("gl_code", glId);
  if (code?.cls !== "editable") return false;
  const site = scopeOf(code.fields.site_id);
  return site === null || (scopeOf(scope) !== null && site === scopeOf(scope));
}

/**
 * A category, a purchase order line, an additional cost or a budget names a code of its own scope
 * (contracts §122.2, §122.8): judged on a create or an append that names one and on an update that
 * changes `gl_code_id` — the same value again passes, so a code whose scope was never wrong never
 * refuses an edit of other fields. A code not in state is `fk_missing: gl_code_id`, which comes first.
 */
export function glCodeScopeInvariant(
  entity: "category" | "purchase_order_line" | "additional_cost" | "budget",
): Invariant {
  return ({ op, current, lookup }) => {
    if (op.kind !== "create" && op.kind !== "update" && op.kind !== "append") return null;
    if (op.kind === "update" && !changes(op, current, "gl_code_id")) return null;
    const record = merged(op, current);
    if (record.deleted_at != null || typeof record.gl_code_id !== "string") return null;
    if (!lookup("gl_code", record.gl_code_id)) return null;
    // A category is the organization's: its scope is no site.
    const scope = entity === "category" ? null : record.site_id;
    return glCodeInScope(lookup, record.gl_code_id, scope) ? null : GL_CODE_OUT_OF_SCOPE;
  };
}

/**
 * One live budget row per site, year and code (contracts §122.4): a create that would leave two is
 * refused `budget_duplicate` — a code of null is the site's total. Two managers offline writing the
 * same amount: the second lands in Needs attention. An update never changes a key, so it never
 * creates a duplicate.
 */
export const budgetDuplicateInvariant: Invariant = ({ op, scan }) => {
  if (op.kind !== "create") return null;
  const fields = entityFields(op.payload);
  if (fields.deleted_at != null) return null;
  const gl = scopeOf(fields.gl_code_id);
  for (const s of scan("budget")) {
    if (s.cls !== "editable" || s.entity_id === op.entity_id || s.fields.deleted_at != null) {
      continue;
    }
    if (
      scopeOf(s.fields.site_id) === scopeOf(fields.site_id) &&
      s.fields.year === fields.year &&
      scopeOf(s.fields.gl_code_id) === gl
    ) {
      return BUDGET_DUPLICATE;
    }
  }
  return null;
};

/**
 * A budget's three keys never change (contracts §122.4): an update writing another `site_id`,
 * `year` or `gl_code_id` (a code to none, too) is refused `budget_key_fixed`. A different amount is
 * the only edit; another key is another row.
 */
export const budgetKeyFixedInvariant: Invariant = ({ op, current }) => {
  if (op.kind !== "update") return null;
  return ["site_id", "year", "gl_code_id"].some((key) => changes(op, current, key))
    ? BUDGET_KEY_FIXED
    : null;
};
