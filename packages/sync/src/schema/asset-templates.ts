// Asset template invariants (contracts §85), checked on the authority only (plan 5.2): a template's
// name is unique among the live asset templates of its scope, in any case
// (`asset_template_name_taken`); an org-wide template names only org-wide procedures, teams and
// parts, a site's template things of its site or org-wide ones (`asset_template_out_of_scope`).
// The rules are §77's for work order templates (`templates.ts`), over the template's PM lines
// (procedure, team) and BOM lines (part) and its vendor (§96.2); categories are org-wide.

import { entityFields } from "../op.ts";
import type { Invariant, InvariantCtx, StateScan } from "../policy.ts";
import { templateNameKey } from "./templates.ts";

type Fields = Readonly<Record<string, unknown>>;

export const ASSET_TEMPLATE_NAME_TAKEN = "asset_template_name_taken";
export const ASSET_TEMPLATE_OUT_OF_SCOPE = "asset_template_out_of_scope";

/**
 * Whether a live asset template other than `exceptId` holds `name` in scope `siteId` (null = the
 * whole organization). A soft-deleted template frees its name.
 */
export function assetTemplateNameTaken(
  scan: StateScan,
  name: unknown,
  siteId: string | null,
  exceptId: string,
): boolean {
  const key = templateNameKey(name);
  if (key === null) return false;
  for (const s of scan("asset_template")) {
    if (s.cls !== "editable" || s.entity_id === exceptId) continue;
    if (s.fields.deleted_at != null) continue;
    if ((s.fields.site_id ?? null) !== siteId) continue;
    if (templateNameKey(s.fields.name) === key) return true;
  }
  return false;
}

/**
 * A create or update that would leave a live asset template with the name another live one of the
 * same scope holds is refused `asset_template_name_taken` (trimmed, any case). Judged when the op
 * writes `name` or `site_id`; a delete frees the name.
 */
export const assetTemplateNameInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("name" in fields) && !("site_id" in fields)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const record = { ...now, ...fields };
  if (record.deleted_at != null) return null;
  const site = typeof record.site_id === "string" ? record.site_id : null;
  return assetTemplateNameTaken(scan, record.name, site, op.entity_id)
    ? ASSET_TEMPLATE_NAME_TAKEN
    : null;
};

/** A record an asset template names (contracts §85.1, the vendor §96.2). */
export type AssetTemplateRef = "procedure" | "team" | "part" | "vendor";

/** What an asset template names in another record: the entity and the id, in order. */
export function assetTemplateRefs(fields: Fields): Array<[AssetTemplateRef, string]> {
  const out: Array<[AssetTemplateRef, string]> = [];
  if (typeof fields.vendor_id === "string") out.push(["vendor", fields.vendor_id]);
  const pm = Array.isArray(fields.pm) ? fields.pm : [];
  for (const line of pm) {
    if (line === null || typeof line !== "object") continue;
    const { procedure_id, team_id } = line as Record<string, unknown>;
    if (typeof procedure_id === "string") out.push(["procedure", procedure_id]);
    if (typeof team_id === "string") out.push(["team", team_id]);
  }
  const bom = Array.isArray(fields.bom) ? fields.bom : [];
  for (const line of bom) {
    if (line === null || typeof line !== "object") continue;
    const { part_id } = line as Record<string, unknown>;
    if (typeof part_id === "string") out.push(["part", part_id]);
  }
  return out;
}

/**
 * The first thing an asset template of scope `siteId` (null = the whole organization) may not
 * name, or null when it may name them all: an org-wide template names only org-wide procedures,
 * teams, parts and vendors; a site's template those of its site or org-wide ones. A record that is not in
 * state is skipped (the web drops what it does not hold when it uses the template); categories
 * are org-wide. The web's Save as template and the Asset templates form ask the same question.
 */
export function assetTemplateScopeProblem(
  lookup: InvariantCtx["lookup"],
  siteId: string | null,
  fields: Fields,
): { entity: AssetTemplateRef; id: string } | null {
  for (const [entity, id] of assetTemplateRefs(fields)) {
    const target = lookup(entity, id);
    if (target?.cls !== "editable") continue;
    const site = typeof target.fields.site_id === "string" ? target.fields.site_id : null;
    if (site !== null && site !== siteId) return { entity, id };
  }
  return null;
}

/** A value as text with object keys in order, so equal JSON compares equal whatever the order. */
function stable(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (typeof value !== "object") return JSON.stringify(value);
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
}

/**
 * An asset template names things in its scope (contracts §85.1): a create, or an update that
 * changes `site_id`, `pm`, `bom` or `vendor_id` (§96.2), is refused `asset_template_out_of_scope` when the merged
 * record breaks `assetTemplateScopeProblem`. The same values again pass (a form resend), so a
 * procedure, team or part that moves later never refuses an edit of the template's other fields.
 */
export const assetTemplateScopeInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const patch = entityFields(op.payload);
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  if (op.kind === "update") {
    const changes = (key: string) => key in patch && stable(patch[key]) !== stable(now[key]);
    if (!["site_id", "pm", "bom", "vendor_id"].some(changes)) return null;
  }
  const merged: Fields = { ...now, ...patch };
  const site = typeof merged.site_id === "string" ? merged.site_id : null;
  return assetTemplateScopeProblem(lookup, site, merged) === null
    ? null
    : ASSET_TEMPLATE_OUT_OF_SCOPE;
};
