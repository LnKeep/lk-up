// Teams in the app (plan 6.1 П1; contracts §69): the `team` rows of the replica (a deleted team
// stays, so old work orders keep its name), the teams a work order or a schedule of a site may
// name (live, of the whole organization or of that site — the authority's `team_out_of_scope`),
// the person's own teams (My work → My teams), who may be a member, and the name check the
// authority repeats (`team_name_taken`: unique among the live teams of one scope, any case).

import { type Actor, canWrite, TEAM_MEMBERS_MAX, TEAM_NAME_MAX } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { useMemo } from "react";
import { useSync } from "../sync/context.tsx";
import { fieldString, useLive, useReplica } from "../sync/replica.ts";

export interface TeamRow {
  id: string;
  /** Null = the whole organization (contracts §68.3). */
  site_id: string | null;
  name: string;
  member_ids: string[];
  lead_id: string | null;
  /**
   * What the team is marked as (contracts §172.2): the stored `kind` as the replica holds it —
   * `washdown` for the Washdown crew, null for a plain team. A kind this build does not know (a newer
   * build's) stays here as it is and is a plain team to every reader (`isWashdownCrew`).
   */
  kind: string | null;
  deleted: boolean;
}

export function toTeamRow(s: EditableState): TeamRow {
  const members = s.fields.member_ids;
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id"),
    name: fieldString(s, "name") ?? "",
    member_ids: Array.isArray(members)
      ? members.filter((m): m is string => typeof m === "string")
      : [],
    lead_id: fieldString(s, "lead_id"),
    kind: fieldString(s, "kind"),
    deleted: s.fields.deleted_at != null,
  };
}

export interface TeamData {
  /** Every team the replica holds, deleted ones included, by name. */
  all: TeamRow[];
  /** Live teams, by name. */
  live: TeamRow[];
  byId: ReadonlyMap<string, TeamRow>;
}

function byName(a: TeamRow, b: TeamRow): number {
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

export function teamData(states: readonly EditableState[]): TeamData {
  const all = states.map(toTeamRow).sort(byName);
  return {
    all,
    live: all.filter((t) => !t.deleted),
    byId: new Map(all.map((t) => [t.id, t])),
  };
}

/** The teams of the replica (the read matrix decides which: §69.1). */
export function useTeams(): TeamData {
  const states = useReplica("team");
  return useMemo(
    () => teamData(states.filter((s): s is EditableState => s.cls === "editable")),
    [states],
  );
}

/** Live teams a record of `siteId` may name: org-wide ones and that site's (contracts §69.2). */
export function teamsInScope(teams: readonly TeamRow[], siteId: string | null): TeamRow[] {
  return teams.filter((t) => !t.deleted && (t.site_id === null || t.site_id === siteId));
}

/** Whether `teamId` is a live team in scope of `siteId`; true for no team. */
export function teamFits(data: TeamData, teamId: string | null, siteId: string | null): boolean {
  if (!teamId) return true;
  const team = data.byId.get(teamId);
  return team !== undefined && !team.deleted && (team.site_id === null || team.site_id === siteId);
}

/** The live teams `personId` is a member of. */
export function teamsOf(teams: readonly TeamRow[], personId: string | null): TeamRow[] {
  if (!personId) return [];
  return teams.filter((t) => !t.deleted && t.member_ids.includes(personId));
}

/**
 * Whether a team is marked **Washdown crew** (contracts §172.2): `kind` is exactly `washdown`. A
 * team with another kind — one a newer build wrote — is a plain team here.
 */
export function isWashdownCrew(team: Pick<TeamRow, "kind">): boolean {
  return team.kind === "washdown";
}

/** The live Washdown crews `personId` is a member of (contracts §172.4: an operator reads only these). */
export function crewsOf(teams: readonly TeamRow[], personId: string | null): TeamRow[] {
  return teamsOf(teams, personId).filter(isWashdownCrew);
}

/** The Washdown crews this person is a member of, from the replica (an operator holds only their own teams). */
export function useMyCrews(): TeamRow[] {
  const sync = useSync();
  const data = useTeams();
  return useMemo(() => crewsOf(data.live, sync.personId), [data.live, sync.personId]);
}

/**
 * Whether one of the crews covers a machine of `siteId`: a crew of that site or an org-wide one
 * (contracts §172.4 — the crew's machines are the machines of its site with a washdown checklist).
 */
export function crewsCoverSite(crews: readonly TeamRow[], siteId: string): boolean {
  return crews.some((c) => c.site_id === null || c.site_id === siteId);
}

/** How a name compares (the authority's `teamNameKey`): trimmed, any case. */
export function teamNameKey(name: string): string {
  return name.trim().toLowerCase();
}

export type TeamNameProblem = "empty" | "too_long" | "taken";

/** The name check before the authority's `team_name_taken`; null when the name may be used. */
export function teamNameProblem(
  name: string,
  teams: readonly TeamRow[],
  siteId: string | null,
  self: string | null,
): TeamNameProblem | null {
  const trimmed = name.trim();
  if (trimmed === "") return "empty";
  if (trimmed.length > TEAM_NAME_MAX) return "too_long";
  const key = teamNameKey(trimmed);
  const clash = teams.some(
    (t) => !t.deleted && t.id !== self && t.site_id === siteId && teamNameKey(t.name) === key,
  );
  return clash ? "taken" : null;
}

/**
 * Who may be a member (contracts §69.4): the people with a live membership at the team's site, or
 * at any site for an org-wide team — as far as this replica knows them.
 */
export function useMemberCandidates(siteId: string | null): string[] {
  const memberships = useLive("membership");
  return useMemo(() => {
    const ids = new Set<string>();
    for (const m of memberships) {
      const person = fieldString(m, "person_id");
      if (!person) continue;
      if (siteId === null || m.fields.site_id === siteId) ids.add(person);
    }
    return [...ids];
  }, [memberships, siteId]);
}

/** The scopes where this person may create a team: null (org-wide) and site ids. */
export function teamScopes(actor: Actor | null): Array<string | null> {
  if (!actor) return [];
  const scopes: Array<string | null> = [];
  if (canWrite(actor, "team", "create", { site_id: null }).ok) scopes.push(null);
  for (const site of actor.site_ids) {
    if (canWrite(actor, "team", "create", { site_id: site }).ok) scopes.push(site);
  }
  return scopes;
}

/** May this person change (or delete) that team? */
export function mayEditTeam(actor: Actor | null, team: TeamRow): boolean {
  return (
    actor !== null &&
    canWrite(actor, "team", "update", { id: team.id, site_id: team.site_id }, { name: team.name })
      .ok
  );
}

export { TEAM_MEMBERS_MAX, TEAM_NAME_MAX };
