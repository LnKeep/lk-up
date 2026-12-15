// Vendor invariants (contracts §84), checked on the authority only (plan 5.2): a vendor's name is
// unique among the live vendors of its scope, in any case (`vendor_name_taken`); an asset or a part
// names a live vendor of its own site or an org-wide one, and an org-wide part only an org-wide
// vendor (`vendor_out_of_scope`).

import { entityFields } from "../op.ts";
import type { Invariant, InvariantCtx, StateScan } from "../policy.ts";

type Fields = Readonly<Record<string, unknown>>;

export const VENDOR_NAME_TAKEN = "vendor_name_taken";
export const VENDOR_OUT_OF_SCOPE = "vendor_out_of_scope";

/** How two vendor names compare: trimmed, any case. */
export function vendorNameKey(name: unknown): string | null {
  return typeof name === "string" && name.trim() !== "" ? name.trim().toLowerCase() : null;
}

/**
 * Whether a live vendor other than `exceptId` holds `name` in scope `siteId` (null = the whole
 * organization). A soft-deleted vendor frees its name.
 */
export function vendorNameTaken(
  scan: StateScan,
  name: unknown,
  siteId: string | null,
  exceptId: string,
): boolean {
  const key = vendorNameKey(name);
  if (key === null) return false;
  for (const s of scan("vendor")) {
    if (s.cls !== "editable" || s.entity_id === exceptId) continue;
    if (s.fields.deleted_at != null) continue;
    if ((s.fields.site_id ?? null) !== siteId) continue;
    if (vendorNameKey(s.fields.name) === key) return true;
  }
  return false;
}

/**
 * A create or update that would leave a live vendor with the name another live vendor of the same
 * scope holds is refused `vendor_name_taken` (trimmed, any case; the scope is the site, or the
 * whole organization). Judged when the op writes `name` or `site_id`; a delete frees the name (the
 * update schema has no `deleted_at`, so a vendor is never undeleted).
 */
export const vendorNameInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("name" in fields) && !("site_id" in fields)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const record = { ...now, ...fields };
  if (record.deleted_at != null) return null;
  const site = typeof record.site_id === "string" ? record.site_id : null;
  return vendorNameTaken(scan, record.name, site, op.entity_id) ? VENDOR_NAME_TAKEN : null;
};

/**
 * Whether vendor `vendorId` may be named by a record of scope `siteId` (null = an org-wide part):
 * live, and org-wide or of that very site. False for a vendor not in state. The web's forms and
 * the asset import ask the same question.
 */
export function vendorInScope(
  lookup: InvariantCtx["lookup"],
  vendorId: unknown,
  siteId: unknown,
): boolean {
  if (typeof vendorId !== "string") return false;
  const vendor = lookup("vendor", vendorId);
  if (vendor?.cls !== "editable" || vendor.fields.deleted_at != null) return false;
  const site = vendor.fields.site_id ?? null;
  return site === null || (typeof siteId === "string" && site === siteId);
}

/**
 * An asset or a part names a live vendor in its scope (contracts §84.2): a create that names one,
 * or an update that changes `vendor_id` or `site_id`, is refused `vendor_out_of_scope` when the
 * merged record's vendor is deleted, of another site, or of a site while the part is org-wide. An
 * update that writes the same values again passes (a form resend), so a vendor deleted later never
 * refuses an edit of other fields. A vendor that is not in state is the FK invariant's.
 */
export const vendorScopeInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const patch = entityFields(op.payload);
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  if (op.kind === "update") {
    const changes = (key: string) => key in patch && (patch[key] ?? null) !== (now[key] ?? null);
    if (!changes("vendor_id") && !changes("site_id")) return null;
  }
  const merged: Fields = { ...now, ...patch };
  if (typeof merged.vendor_id !== "string") return null;
  if (!lookup("vendor", merged.vendor_id)) return null;
  return vendorInScope(lookup, merged.vendor_id, merged.site_id ?? null)
    ? null
    : VENDOR_OUT_OF_SCOPE;
};
