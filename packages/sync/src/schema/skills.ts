// Skill invariants (contracts §87.1), checked on the authority only (plan 5.2): a skill's name is
// unique among the live skills of its scope, in any case (`skill_name_taken`). Nothing else about
// skills or certifications is refused: assigning a work order to someone without a valid
// certification for a required skill only warns in the app (an offline assignment must never
// bounce), and a certification may name any skill (a renewal is a second row of the same skill).

import { entityFields } from "../op.ts";
import type { Invariant, StateScan } from "../policy.ts";

type Fields = Readonly<Record<string, unknown>>;

export const SKILL_NAME_TAKEN = "skill_name_taken";

/** How two skill names compare: trimmed, any case (`Forklift` and `forklift ` are one name). */
export function skillNameKey(name: unknown): string | null {
  return typeof name === "string" && name.trim() !== "" ? name.trim().toLowerCase() : null;
}

/**
 * Whether a live skill other than `exceptId` holds `name` in scope `siteId` (null = the whole
 * organization). A soft-deleted skill frees its name.
 */
export function skillNameTaken(
  scan: StateScan,
  name: unknown,
  siteId: string | null,
  exceptId: string,
): boolean {
  const key = skillNameKey(name);
  if (key === null) return false;
  for (const s of scan("skill")) {
    if (s.cls !== "editable" || s.entity_id === exceptId) continue;
    if (s.fields.deleted_at != null) continue;
    if ((s.fields.site_id ?? null) !== siteId) continue;
    if (skillNameKey(s.fields.name) === key) return true;
  }
  return false;
}

/**
 * A create or update that would leave a live skill with the name another live skill of the same
 * scope holds is refused `skill_name_taken` (trimmed, any case; the scope is the site or the whole
 * organization). Judged when the op writes `name` or `site_id`; a delete frees the name.
 */
export const skillNameInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("name" in fields) && !("site_id" in fields)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const record = { ...now, ...fields };
  if (record.deleted_at != null) return null;
  const site = typeof record.site_id === "string" ? record.site_id : null;
  return skillNameTaken(scan, record.name, site, op.entity_id) ? SKILL_NAME_TAKEN : null;
};
