// Contractor people (contracts §99.2), checked on the authority only (plan 5.2). A person of kind
// `contractor` is made by the server for one contractor link: it names a live site
// (`contractor_site_id`) and a staff person names none (`contractor_site_mismatch`); neither field
// ever changes after the create (`contractor_kind_fixed`); and no membership ever names a
// contractor (`contractor_no_membership`) — a contractor belongs to no site's people and so to no
// picker. Who may write a contractor at all is the matrix's (only the instance).

import { entityFields } from "../op.ts";
import type { Invariant, StateLookup } from "../policy.ts";

export const CONTRACTOR_SITE_MISMATCH = "contractor_site_mismatch";
export const CONTRACTOR_KIND_FIXED = "contractor_kind_fixed";
export const CONTRACTOR_NO_MEMBERSHIP = "contractor_no_membership";

/** Whether `personId` is a person of kind `contractor` in state (deleted or not). */
export function isContractorPerson(lookup: StateLookup, personId: unknown): boolean {
  if (typeof personId !== "string") return false;
  const person = lookup("person", personId);
  return person?.cls === "editable" && person.fields.kind === "contractor";
}

/**
 * A person create: a contractor names a live site, a staff person none (`contractor_site_mismatch`).
 * An update that names `kind` or `contractor_site_id` with another value than the record holds is
 * refused `contractor_kind_fixed` (the same values again pass, so a resend is harmless).
 */
export const contractorPersonInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (op.kind === "update") {
    const now = current?.cls === "editable" ? current.fields : {};
    for (const key of ["kind", "contractor_site_id"]) {
      if (key in fields && (fields[key] ?? null) !== (now[key] ?? null)) {
        return CONTRACTOR_KIND_FIXED;
      }
    }
    return null;
  }
  const contractor = fields.kind === "contractor";
  const siteId = fields.contractor_site_id ?? null;
  if (!contractor) return siteId === null ? null : CONTRACTOR_SITE_MISMATCH;
  if (typeof siteId !== "string") return CONTRACTOR_SITE_MISMATCH;
  const site = lookup("site", siteId);
  return site?.cls === "editable" && site.fields.deleted_at == null
    ? null
    : CONTRACTOR_SITE_MISMATCH;
};

/**
 * A membership create or update naming a contractor person is refused
 * `contractor_no_membership`: a contractor belongs to no site's people (contracts §99.2).
 */
export const contractorMembershipInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  const personId =
    "person_id" in fields
      ? fields.person_id
      : current?.cls === "editable"
        ? current.fields.person_id
        : undefined;
  return isContractorPerson(lookup, personId) ? CONTRACTOR_NO_MEMBERSHIP : null;
};
