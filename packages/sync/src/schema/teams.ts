// Team invariants (contracts §69), checked on the authority only (plan 5.2): a team's name is
// unique among the live teams of its scope, in any case (`team_name_taken`); its members are
// people in state (`fk_missing: member_ids` — the FK invariant reads single columns, not a JSON
// list) and its lead is one of them (`team_lead_not_member`); a work order or a PM schedule names
// a live team of the whole organization or of its own site (`team_out_of_scope`).

import { entityFields } from "../op.ts";
import type { Invariant, InvariantCtx, StateScan } from "../policy.ts";

type Fields = Readonly<Record<string, unknown>>;

export const TEAM_NAME_TAKEN = "team_name_taken";
export const TEAM_OUT_OF_SCOPE = "team_out_of_scope";
export const TEAM_LEAD_NOT_MEMBER = "team_lead_not_member";

/** How two team names compare: trimmed, any case (`Mechanics` and `mechanics ` are one name). */
export function teamNameKey(name: unknown): string | null {
  return typeof name === "string" && name.trim() !== "" ? name.trim().toLowerCase() : null;
}

/**
 * Whether a live team other than `exceptId` holds `name` in scope `siteId` (null = the whole
 * organization). A soft-deleted team frees its name.
 */
export function teamNameTaken(
  scan: StateScan,
  name: unknown,
  siteId: string | null,
  exceptId: string,
): boolean {
  const key = teamNameKey(name);
  if (key === null) return false;
  for (const s of scan("team")) {
    if (s.cls !== "editable" || s.entity_id === exceptId) continue;
    if (s.fields.deleted_at != null) continue;
    if ((s.fields.site_id ?? null) !== siteId) continue;
    if (teamNameKey(s.fields.name) === key) return true;
  }
  return false;
}

/**
 * A create or update that would leave a live team with the name another live team of the same
 * scope holds is refused `team_name_taken` (names compare trimmed, in any case; the scope is the
 * site, or the whole organization). Judged when the op writes `name` or `site_id`; a delete
 * frees the name (a deleted team is never undeleted through an update: the update schema has no
 * `deleted_at`).
 */
export const teamNameInvariant: Invariant = ({ op, current, scan }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("name" in fields) && !("site_id" in fields) && !("deleted_at" in fields)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const record = { ...now, ...fields };
  if (record.deleted_at != null) return null;
  const site = typeof record.site_id === "string" ? record.site_id : null;
  return teamNameTaken(scan, record.name, site, op.entity_id) ? TEAM_NAME_TAKEN : null;
};

/**
 * The members and the lead of a team, on the record as it will be after a create or update: every
 * id in `member_ids` the op writes names a person in state (`fk_missing: member_ids`), and the
 * lead (when set) is a member (`team_lead_not_member`). Either field may come alone; the other is
 * the current one.
 */
export const teamMembersInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const fields = entityFields(op.payload);
  if (!("member_ids" in fields) && !("lead_id" in fields)) return null;
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  const members = "member_ids" in fields ? fields.member_ids : now.member_ids;
  const lead = "lead_id" in fields ? fields.lead_id : now.lead_id;
  if ("member_ids" in fields && Array.isArray(members)) {
    for (const id of members) {
      if (typeof id !== "string" || !lookup("person", id)) return "fk_missing: member_ids";
    }
  }
  if (lead == null) return null;
  return Array.isArray(members) && members.includes(lead) ? null : TEAM_LEAD_NOT_MEMBER;
};

/**
 * Whether team `teamId` is live and of the whole organization or of site `siteId` — the teams a
 * work order or a schedule of that site may name (contracts §69.2). False for a team not in state.
 */
export function teamInScope(
  lookup: InvariantCtx["lookup"],
  teamId: unknown,
  siteId: unknown,
): boolean {
  if (typeof teamId !== "string") return false;
  const team = lookup("team", teamId);
  if (team?.cls !== "editable" || team.fields.deleted_at != null) return false;
  const site = team.fields.site_id ?? null;
  return site === null || site === siteId;
}

/**
 * A work order or a PM schedule names a live team of the whole organization or of its own site
 * (contracts §69.2): a create that names one, or an update that changes `team_id` or `site_id`, is
 * refused `team_out_of_scope` when the merged record's team is deleted or of another site. An
 * update that writes the same values again changes nothing and passes (a form resend), so a team
 * deleted or moved later never refuses an edit of other fields. A team that is not in state is the
 * FK invariant's.
 */
export const teamScopeInvariant: Invariant = ({ op, current, lookup }) => {
  if (op.kind !== "create" && op.kind !== "update") return null;
  const patch = entityFields(op.payload);
  const now: Fields = current?.cls === "editable" ? current.fields : {};
  if (op.kind === "update") {
    const changes = (key: string) => key in patch && (patch[key] ?? null) !== (now[key] ?? null);
    if (!changes("team_id") && !changes("site_id")) return null;
  }
  const merged: Fields = { ...now, ...patch };
  if (typeof merged.team_id !== "string") return null;
  if (!lookup("team", merged.team_id)) return null;
  return teamInScope(lookup, merged.team_id, merged.site_id) ? null : TEAM_OUT_OF_SCOPE;
};
