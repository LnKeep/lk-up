// Vendor prices and vendor documents (contracts §101), checked on the authority only (plan 5.2):
// - 101.1 an offer (`vendor_part`) sits in its part's scope — a site's part: its site; an org-wide
//   part: the whole organization or one site — and names a live vendor that is org-wide or of the
//   offer's site (`vendor_part_out_of_scope`);
// - 101.2 one live offer per part, vendor and scope (`vendor_part_duplicate`) and at most one live
//   preferred offer per part and scope (`vendor_part_preferred_taken`);
// - 101.6 a vendor's document sits in its vendor's scope (`vendor_document_out_of_scope`).

import { entityFields } from "../op.ts";
import type { Invariant, InvariantCtx } from "../policy.ts";
import type { EntityState } from "../state.ts";

type Fields = Readonly<Record<string, unknown>>;

export const VENDOR_PART_OUT_OF_SCOPE = "vendor_part_out_of_scope";
export const VENDOR_PART_DUPLICATE = "vendor_part_duplicate";
export const VENDOR_PART_PREFERRED_TAKEN = "vendor_part_preferred_taken";
export const VENDOR_DOCUMENT_OUT_OF_SCOPE = "vendor_document_out_of_scope";

const scopeOf = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const isLive = (s: EntityState | undefined): s is EntityState & { cls: "editable" } =>
  s?.cls === "editable" && s.fields.deleted_at == null;

/** The op's record after it: the current fields with the op's on top. */
function merged(op: Parameters<Invariant>[0]["op"], current: EntityState | undefined): Fields {
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  return { ...now, ...entityFields(op.payload) };
}

/** Whether an update changes one of `keys` (a create always does). */
function changes(
  op: Parameters<Invariant>[0]["op"],
  current: EntityState | undefined,
  keys: readonly string[],
): boolean {
  if (op.kind === "create") return true;
  const patch = entityFields(op.payload);
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  return keys.some((k) => k in patch && (patch[k] ?? null) !== (now[k] ?? null));
}

/**
 * Whether an offer of part `partId` (as `lookup` holds it) may have scope `siteId` and name vendor
 * `vendorId` (contracts §101.1): a site's part — only its own site; an org-wide part — the whole
 * organization (null) or a site; the vendor live and org-wide or of that very site. False for a
 * part or a vendor not in state (the FK invariant names those). The web's form and the import ask
 * the same question.
 */
export function offerFits(
  lookup: InvariantCtx["lookup"],
  partId: unknown,
  vendorId: unknown,
  siteId: unknown,
): boolean {
  if (typeof partId !== "string" || typeof vendorId !== "string") return false;
  const part = lookup("part", partId);
  const vendor = lookup("vendor", vendorId);
  if (part?.cls !== "editable" || !isLive(vendor)) return false;
  const scope = scopeOf(siteId);
  const partSite = scopeOf(part.fields.site_id);
  if (partSite !== null && scope !== partSite) return false;
  const vendorSite = scopeOf(vendor.fields.site_id);
  return vendorSite === null || vendorSite === scope;
}

/**
 * An offer in its part's scope with a live vendor of that scope (contracts §101.1): judged on a
 * create and on an update that changes `part_id`, `vendor_id` or `site_id` (the same values again
 * pass, so a vendor deleted later never refuses an edit of the price). A part or a vendor not in
 * state is the FK invariant's.
 */
export const vendorPartScopeInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  if (!changes(op, current, ["part_id", "vendor_id", "site_id"])) return null;
  const record = merged(op, current);
  if (record.deleted_at != null) return null;
  if (typeof record.part_id !== "string" || typeof record.vendor_id !== "string") return null;
  if (!lookup("part", record.part_id) || !lookup("vendor", record.vendor_id)) return null;
  return offerFits(lookup, record.part_id, record.vendor_id, record.site_id)
    ? null
    : VENDOR_PART_OUT_OF_SCOPE;
};

/**
 * One live offer per part, vendor and scope; at most one live preferred offer per part and scope
 * (contracts §101.2). Judged when the op writes one of the keys that decide it, and only while the
 * record stays live: a delete or an unmarked offer frees its place, and so does an offer whose
 * vendor was deleted (it is never the preferred one any more, and nobody sees it to unmark it).
 */
export const vendorPartUniqueInvariant: Invariant = ({ op, current, scan, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  const record = merged(op, current);
  if (record.deleted_at != null) return null;
  const keys = ["part_id", "vendor_id", "site_id"];
  const writesKey = op.kind === "create" || keys.some((k) => k in fields);
  const writesPreferred = op.kind === "create" || "preferred" in fields || writesKey;
  if (!writesKey && !writesPreferred) return null;
  const scope = scopeOf(record.site_id);
  for (const s of scan("vendor_part")) {
    if (!isLive(s) || s.entity_id === op.entity_id) continue;
    if (s.fields.part_id !== record.part_id || scopeOf(s.fields.site_id) !== scope) continue;
    if (writesKey && s.fields.vendor_id === record.vendor_id) return VENDOR_PART_DUPLICATE;
    if (
      writesPreferred &&
      record.preferred === true &&
      s.fields.preferred === true &&
      typeof s.fields.vendor_id === "string" &&
      isLive(lookup("vendor", s.fields.vendor_id))
    ) {
      return VENDOR_PART_PREFERRED_TAKEN;
    }
  }
  return null;
};

/**
 * A vendor's document sits in its vendor's scope (contracts §101.6): judged on a create and on an
 * update that changes `vendor_id` or `site_id`. A vendor not in state is the FK invariant's; a
 * deleted vendor on a create is `parent_deleted: vendor`.
 */
export const vendorDocumentScopeInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  if (!changes(op, current, ["vendor_id", "site_id"])) return null;
  const record = merged(op, current);
  if (record.deleted_at != null || typeof record.vendor_id !== "string") return null;
  const vendor = lookup("vendor", record.vendor_id);
  if (vendor?.cls !== "editable") return null;
  return scopeOf(vendor.fields.site_id) === scopeOf(record.site_id)
    ? null
    : VENDOR_DOCUMENT_OUT_OF_SCOPE;
};
