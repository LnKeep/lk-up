// Org-wide parts (contracts §76), checked on the authority only (plan 5.2): a part's code is never
// shared between an org-wide part and any other part — org-wide or of a site — in any case
// (`part_code_taken`; the `(site_id, code)` index of the projection cannot see a null site), and
// an org-wide part becomes a site's only while every live movement and compatibility row of it is
// on that site (`part_scope_has_other_sites`). The numbering rule (§44) skips such a code too: the
// `part_code` counter is one per organization already, so a null site needs no scope of its own.
// The machine's bill of materials (contracts §80.1): a compatibility row's `qty`, when set, is
// a positive number in the part's unit, whole for a count unit (`bom_qty_invalid`).

import { bomQtyValid } from "@lkup/schema";
import { entityFields, type Op } from "../op.ts";
import type { Invariant, StateScan } from "../policy.ts";
import { siteCodeTaken } from "./invariants.ts";

type Fields = Readonly<Record<string, unknown>>;

export const PART_CODE_TAKEN = "part_code_taken";
export const PART_SCOPE_HAS_OTHER_SITES = "part_scope_has_other_sites";
export const BOM_QTY_INVALID = "bom_qty_invalid";
export const BOM_DUPLICATE = "bom_duplicate";

/** How two part codes compare across scopes: trimmed, any case (`p-0042` is `P-0042`). */
export function partCodeKey(code: unknown): string | null {
  return typeof code === "string" && code.trim() !== "" ? code.trim().toLowerCase() : null;
}

/**
 * Whether a part other than `exceptId` holds `code` across scopes (contracts §76.3): for an
 * org-wide part (`siteId` null) any other part, org-wide or of a site; for a site's part an
 * org-wide one. Same-site codes are `duplicate_code`'s (`uniqueSiteCodeInvariant`). Soft-deleted
 * parts keep their code, as they do in the site index (labels already carry it) — except a part
 * merged into another (contracts §94.2, `merged_into_id` set): it no longer holds its code across
 * scopes, so the kept part may become org-wide with the code two sites shared.
 */
export function partCodeTaken(
  scan: StateScan,
  code: unknown,
  siteId: string | null,
  exceptId: string,
): boolean {
  const key = partCodeKey(code);
  if (key === null) return false;
  for (const s of scan("part")) {
    if (s.cls !== "editable" || s.entity_id === exceptId) continue;
    if (typeof s.fields.merged_into_id === "string") continue;
    const other = typeof s.fields.site_id === "string" ? s.fields.site_id : null;
    if (siteId !== null && other !== null) continue;
    if (partCodeKey(s.fields.code) === key) return true;
  }
  return false;
}

/**
 * A create or update that would leave a part with a code an org-wide part holds — or, for an
 * org-wide part, a code any other part holds — is refused `part_code_taken` (any case). Judged
 * when the op writes `code` or `site_id`.
 */
export const partCodeTakenInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("code" in fields) && !("site_id" in fields)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const record = { ...now, ...fields };
  const site = typeof record.site_id === "string" ? record.site_id : null;
  return partCodeTaken(scan, record.code, site, op.entity_id) ? PART_CODE_TAKEN : null;
};

/** The sites other than `siteId` where the part still has a live movement or compatibility row. */
export function partOtherSites(scan: StateScan, partId: string, siteId: string): string[] {
  const out = new Set<string>();
  for (const m of scan("inventory_movement")) {
    if (m.cls !== "row" || m.retracted_by !== null || m.fields.retracts != null) continue;
    if (m.fields.part_id !== partId || m.fields.site_id === siteId) continue;
    out.add(String(m.fields.site_id));
  }
  for (const c of scan("part_compatibility")) {
    if (c.cls !== "editable" || c.fields.deleted_at != null) continue;
    if (c.fields.part_id !== partId || c.fields.site_id === siteId) continue;
    out.add(String(c.fields.site_id));
  }
  return [...out].sort();
}

/**
 * An org-wide part goes to one site (contracts §76.4) only while every live movement (neither
 * retracted nor a retract row) and every live compatibility row of it is on that site, else
 * `part_scope_has_other_sites`. A site's part made org-wide moves nothing and needs no check; a
 * move between two sites is as before §76.
 */
export const partScopeInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "update" || !("site_id" in op.payload)) return null;
  if (current?.cls !== "editable" || current.fields.site_id != null) return null;
  const target = op.payload.site_id;
  if (typeof target !== "string") return null;
  return partOtherSites(scan, op.entity_id, target).length > 0 ? PART_SCOPE_HAS_OTHER_SITES : null;
};

/**
 * The numbering rule's skip (contracts §44, §76.3): a formatted code the op's site already holds
 * (`siteCodeTaken`), or one `partCodeTaken` refuses for the op's scope (an org-wide part's code
 * anywhere, a site part's among the org-wide ones).
 */
export function partNumberTaken(code: string, op: Op, scan: StateScan): boolean {
  const site = typeof op.payload.site_id === "string" ? op.payload.site_id : null;
  return (
    (site !== null && siteCodeTaken("part", code, op, scan)) ||
    partCodeTaken(scan, code, site, op.entity_id)
  );
}

/**
 * A BOM quantity (contracts §80.1): a create or update of a compatibility row that leaves `qty`
 * set is refused `bom_qty_invalid` unless it is a finite number above zero, whole when the part's
 * unit counts things (§72.3; the part as stored, `pc` without a unit). Null is «fits» and always
 * fine. Judged when the op writes `qty` or `part_id`; a later change of the part's unit leaves
 * the lines it already has as they are.
 */
export const bomQtyInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("qty" in fields) && !("part_id" in fields)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const qty = "qty" in fields ? fields.qty : now.qty;
  if (qty === null || qty === undefined) return null;
  const partId = "part_id" in fields ? fields.part_id : now.part_id;
  const part = typeof partId === "string" ? lookup("part", partId) : undefined;
  const unit = part?.cls === "editable" ? part.fields.unit : undefined;
  return bomQtyValid(qty, typeof unit === "string" ? unit : null) ? null : BOM_QTY_INVALID;
};
