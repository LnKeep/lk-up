// Work order template invariants (contracts §77), checked on the authority only (plan 5.2): a
// template's name is unique among the live templates of its scope, in any case
// (`template_name_taken`); an org-wide template names only org-wide things and no asset, a site's
// template things of its site or org-wide ones (`template_out_of_scope`); a work order keeps the
// template it was made from (`template_fixed`).

import { entityFields } from "../op.ts";
import type { Invariant, InvariantCtx, StateScan } from "../policy.ts";

type Fields = Readonly<Record<string, unknown>>;

export const TEMPLATE_NAME_TAKEN = "template_name_taken";
export const TEMPLATE_OUT_OF_SCOPE = "template_out_of_scope";
export const TEMPLATE_FIXED = "template_fixed";

/** How two template names compare: trimmed, any case. */
export function templateNameKey(name: unknown): string | null {
  return typeof name === "string" && name.trim() !== "" ? name.trim().toLowerCase() : null;
}

/**
 * Whether a live template other than `exceptId` holds `name` in scope `siteId` (null = the whole
 * organization). A soft-deleted template frees its name.
 */
export function templateNameTaken(
  scan: StateScan,
  name: unknown,
  siteId: string | null,
  exceptId: string,
): boolean {
  const key = templateNameKey(name);
  if (key === null) return false;
  for (const s of scan("work_order_template")) {
    if (s.cls !== "editable" || s.entity_id === exceptId) continue;
    if (s.fields.deleted_at != null) continue;
    if ((s.fields.site_id ?? null) !== siteId) continue;
    if (templateNameKey(s.fields.name) === key) return true;
  }
  return false;
}

/**
 * A create or update that would leave a live template with the name another live template of the
 * same scope holds is refused `template_name_taken` (trimmed, any case; the scope is the site, or
 * the whole organization). Judged when the op writes `name` or `site_id`; a delete frees the name
 * (the update schema has no `deleted_at`, so a template is never undeleted).
 */
export const templateNameInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("name" in fields) && !("site_id" in fields)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const record = { ...now, ...fields };
  if (record.deleted_at != null) return null;
  const site = typeof record.site_id === "string" ? record.site_id : null;
  return templateNameTaken(scan, record.name, site, op.entity_id) ? TEMPLATE_NAME_TAKEN : null;
};

/** The fields of a template that name a record with a site (contracts §77.1). */
const SCOPED_REFS = [
  ["procedure_id", "procedure"],
  ["team_id", "team"],
  ["asset_id", "asset"],
] as const;

/**
 * Why a template of scope `siteId` (null = the whole organization) may not name `fields`' things,
 * or null when it may: an org-wide template names an org-wide procedure and team and no asset; a
 * site's template names a procedure and a team of its site or org-wide ones, and an asset of its
 * site. A record that is not in state is skipped (the FK invariant's); categories are org-wide.
 * The web's Save as template and the Templates form ask the same question (`templateScopeProblem`).
 */
export function templateScopeProblem(
  lookup: InvariantCtx["lookup"],
  siteId: string | null,
  fields: Fields,
): "procedure_id" | "team_id" | "asset_id" | null {
  for (const [column, entity] of SCOPED_REFS) {
    const id = fields[column];
    if (typeof id !== "string") continue;
    if (column === "asset_id" && siteId === null) return column;
    const target = lookup(entity, id);
    if (target?.cls !== "editable") continue;
    const site = typeof target.fields.site_id === "string" ? target.fields.site_id : null;
    if (column === "asset_id" ? site !== siteId : site !== null && site !== siteId) return column;
  }
  return null;
}

/**
 * A template names things in its scope (contracts §77.1): a create, or an update that changes
 * `site_id`, `procedure_id`, `team_id` or `asset_id`, is refused `template_out_of_scope` when the
 * merged record breaks `templateScopeProblem`. The same values again pass (a form resend), so a
 * procedure or team that moves later never refuses an edit of the template's other fields.
 */
export const templateScopeInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const patch = entityFields(op.payload);
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  if (op.kind === "update") {
    const changes = (key: string) => key in patch && (patch[key] ?? null) !== (now[key] ?? null);
    if (!["site_id", "procedure_id", "team_id", "asset_id"].some(changes)) return null;
  }
  const merged: Fields = { ...now, ...patch };
  const site = typeof merged.site_id === "string" ? merged.site_id : null;
  return templateScopeProblem(lookup, site, merged) === null ? null : TEMPLATE_OUT_OF_SCOPE;
};

/**
 * A work order's `template_id` is written with its create and never changed after (contracts
 * §77.2: it records where the work order came from, for reports): an update that writes another
 * value is refused `template_fixed`; the same value again passes (a form resend).
 */
export const templateFixedInvariant: Invariant = ({ op, current }) => {
  if (op.kind !== "update" || current?.cls !== "editable") return null;
  const patch = entityFields(op.payload);
  if (!("template_id" in patch)) return null;
  return (patch.template_id ?? null) === (current.fields.template_id ?? null)
    ? null
    : TEMPLATE_FIXED;
};
