// The team on a work order's card (contracts §69.4): beside the assignee, a **Team** select for
// whoever may change the assignee (the matrix's rule for `team_id`), the team's name for everyone
// else. Live teams of the organization and of the work order's site are offered; a team the work
// order already has that no longer fits (deleted, or of another site) stays as its own option.
// Changing the team never touches the helpers (one `team_id` update).

import { useLingui } from "@lingui/react/macro";
import type { EditableState } from "@lkup/sync";
import { Select } from "@lkup/ui";
import { useId, useState } from "react";
import { teamsInScope, useTeams } from "../lib/teams.ts";
import { isOpenWork, mayUpdateWorkOrder, statusOf } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor } from "../sync/replica.ts";
import { onlyWithModule } from "./ModuleOnly.tsx";

function WoTeamFactBody({ wo }: { wo: EditableState }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const teams = useTeams();
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const teamId = fieldString(wo, "team_id");
  const siteId = fieldString(wo, "site_id");
  const team = teamId ? teams.byId.get(teamId) : undefined;
  const options = teamsInScope(teams.live, siteId);
  const kept = teamId !== null && !options.some((o) => o.id === teamId);
  const editable =
    isOpenWork(statusOf(wo)) && mayUpdateWorkOrder(actor, wo.fields, { team_id: teamId });
  const teamName = team?.name ?? "";
  const label = team ? (team.deleted ? t`${teamName} (removed)` : teamName) : t`Unknown team`;

  async function choose(next: string): Promise<void> {
    const value = next === "" ? null : next;
    if (value === teamId || busy) return;
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "work_order",
        entity_id: wo.entity_id,
        kind: "update",
        payload: { team_id: value },
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <dt>{editable ? <label htmlFor={id}>{t`Team`}</label> : t`Team`}</dt>
      <dd data-testid="wo-team">
        {editable ? (
          <Select
            id={id}
            value={teamId ?? ""}
            disabled={busy}
            data-testid="wo-team-select"
            onChange={(e) => void choose(e.target.value)}
          >
            <option value="">{t`No team`}</option>
            {kept && teamId ? <option value={teamId}>{label}</option> : null}
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </Select>
        ) : teamId ? (
          label
        ) : (
          <span className="ui-muted">{t`No team`}</span>
        )}
        {error ? (
          <span className="ui-field__error" role="alert">
            {error}
          </span>
        ) : null}
      </dd>
    </>
  );
}

/** Contracts §95.1: only while the teams module is on. */
export const WoTeamFact = onlyWithModule("teams", WoTeamFactBody);
