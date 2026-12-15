// `/settings/teams` (plan 6.1 П1; contracts §69.4): the teams a work order or a PM schedule can be
// assigned to. Managers add, edit and delete them — a team of one site (a manager there) or of the
// whole organization (a manager anywhere); everyone else who reads teams sees the list read-only
// (a viewer and a technician every team of their sites, an operator the teams they are in).
// Every change is one `team` op through the sync queue. A deleted team stays in the replica, so
// the work orders that carry it keep its name; the forms stop offering it.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, Field, Input, PageHeader, Select, StatusBadge } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import {
  isWashdownCrew,
  mayEditTeam,
  TEAM_MEMBERS_MAX,
  TEAM_NAME_MAX,
  type TeamNameProblem,
  type TeamRow,
  teamNameProblem,
  teamScopes,
  useMemberCandidates,
  useTeams,
} from "../../lib/teams.ts";
import { isOpenWork, statusOf, usePersonNames, useSiteNames } from "../../lib/work-orders.tsx";
import { useSync } from "../../sync/context.tsx";
import { useActor, useLive, usePendingKeys } from "../../sync/replica.ts";
import { AdminTable, SyncStateBadge } from "./shared.tsx";

/** The scope select's value for the whole organization (a site id is a ULID, never this). */
const ORG = "org";

export function TeamsPage() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  if (actor === null) {
    return (
      <>
        <PageHeader title={t`Teams`} />
        <p className="ui-muted settings__waiting" aria-live="polite">
          {sync.state.lastSyncAt === null ? (
            <Trans>Waiting for the first sync…</Trans>
          ) : (
            <Trans>You are not on any site yet.</Trans>
          )}
        </p>
      </>
    );
  }
  return <TeamsScreen />;
}

/** Open work orders per team id: what the list counts. */
function useOpenWork(): Map<string, number> {
  const orders = useLive("work_order");
  return useMemo(() => {
    const counts = new Map<string, number>();
    for (const wo of orders) {
      const team = wo.fields.team_id;
      if (typeof team === "string" && isOpenWork(statusOf(wo))) {
        counts.set(team, (counts.get(team) ?? 0) + 1);
      }
    }
    return counts;
  }, [orders]);
}

type Editing = { kind: "new" } | { kind: "edit"; team: TeamRow } | null;

function TeamsScreen() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const data = useTeams();
  const names = usePersonNames();
  const sites = useSiteNames();
  const pending = usePendingKeys();
  const open = useOpenWork();
  const scopes = teamScopes(actor);
  const [editing, setEditing] = useState<Editing>(null);
  const [deleting, setDeleting] = useState<TeamRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scopeName = (siteId: string | null) =>
    siteId === null ? t`Whole organization` : (sites.get(siteId) ?? t`Another site`);
  const person = (id: string) => names.get(id) ?? t`Unknown person`;

  async function remove(team: TeamRow): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await sync.write({ entity: "team", entity_id: team.id, kind: "delete", payload: {} });
      setDeleting(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const deletingName = deleting?.name ?? "";
  const deletingOpen = deleting ? (open.get(deleting.id) ?? 0) : 0;
  return (
    <>
      <PageHeader
        title={t`Teams`}
        description={t`Groups of people a work order or a PM schedule can be assigned to.`}
      />
      {scopes.length > 0 && editing === null ? (
        <p className="settings__form-actions">
          <Button
            variant="primary"
            data-testid="team-new"
            onClick={() => setEditing({ kind: "new" })}
          >
            <Trans>New team</Trans>
          </Button>
        </p>
      ) : null}
      {editing !== null ? (
        <TeamForm
          key={editing.kind === "edit" ? editing.team.id : "new"}
          team={editing.kind === "edit" ? editing.team : null}
          scopes={scopes}
          teams={data.all}
          scopeName={scopeName}
          onDone={() => setEditing(null)}
        />
      ) : null}
      <section className="wo__section" aria-labelledby="teams-title" data-testid="teams">
        <h2 id="teams-title" className="wo__section-title">
          <Trans>Teams</Trans>
        </h2>
        <AdminTable
          caption={t`Teams`}
          empty={
            scopes.length > 0
              ? t`No teams yet. Add one: Mechanics, Electricians, Night shift.`
              : t`No teams you can see.`
          }
          rows={data.live}
          rowKey={(r) => r.id}
          columns={[
            {
              key: "name",
              header: t`Name`,
              render: (r) => (
                <span className="categories__label" data-testid="team-name-cell">
                  {r.name}
                  {/* Contracts §172.4: the list tags a Washdown crew. */}
                  {isWashdownCrew(r) ? (
                    <StatusBadge tone="neutral" data-testid="team-crew-tag">
                      {t`Washdown crew`}
                    </StatusBadge>
                  ) : null}
                  {pending.has(`team/${r.id}`) ? <SyncStateBadge pending /> : null}
                </span>
              ),
            },
            { key: "scope", header: t`Scope`, render: (r) => scopeName(r.site_id) },
            {
              key: "members",
              header: t`Members`,
              render: (r) =>
                r.member_ids.length === 0 ? (
                  <span className="ui-muted">{t`Nobody yet`}</span>
                ) : (
                  <span data-testid="team-members-cell">{r.member_ids.map(person).join(", ")}</span>
                ),
            },
            {
              key: "lead",
              header: t`Team lead`,
              render: (r) => (r.lead_id ? person(r.lead_id) : <span className="ui-muted">—</span>),
            },
            {
              key: "open",
              header: t`Open work orders`,
              align: "end",
              phone: "end",
              render: (r) => <span className="ui-mono">{open.get(r.id) ?? 0}</span>,
            },
            {
              key: "actions",
              header: t`Actions`,
              actions: true,
              render: (r) =>
                mayEditTeam(actor, r) ? (
                  <span className="settings__badges">
                    <Button
                      size="sm"
                      disabled={busy || editing !== null}
                      onClick={() => setEditing({ kind: "edit", team: r })}
                    >
                      <Trans>Edit</Trans>
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy}
                      onClick={() => setDeleting(r)}
                    >
                      <Trans>Delete</Trans>
                    </Button>
                  </span>
                ) : null,
            },
          ]}
        />
        {error ? (
          <p className="wo__error" role="alert">
            <Trans>The change could not be saved: {error}</Trans>
          </p>
        ) : null}
      </section>
      {deleting ? (
        <Dialog
          title={t`Delete “${deletingName}”?`}
          onClose={() => setDeleting(null)}
          closeLabel={t`Cancel`}
          busy={busy}
          data-testid="team-delete"
          actions={
            <>
              <Button variant="danger" disabled={busy} onClick={() => void remove(deleting)}>
                <Trans>Delete</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setDeleting(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Plural
              value={deletingOpen}
              _0="No open work order has it."
              one="# open work order has it."
              other="# open work orders have it."
            />{" "}
            <Trans>
              Work orders keep its name, marked as removed; new work orders can no longer pick it.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </>
  );
}

function TeamForm({
  team,
  scopes,
  teams,
  scopeName,
  onDone,
}: {
  /** The team being edited; null for a new one. */
  team: TeamRow | null;
  /** Where this person may keep a team: null = the whole organization, else a site id. */
  scopes: ReadonlyArray<string | null>;
  teams: readonly TeamRow[];
  scopeName: (siteId: string | null) => string;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const names = usePersonNames();
  const ids = { name: useId(), scope: useId(), lead: useId(), crew: useId() };
  const firstScope = scopes.includes(null) ? null : (scopes[0] ?? null);
  const [name, setName] = useState(team?.name ?? "");
  const [scope, setScope] = useState<string | null>(team ? team.site_id : firstScope);
  const [members, setMembers] = useState<string[]>(team?.member_ids ?? []);
  const [lead, setLead] = useState<string>(team?.lead_id ?? "");
  // Contracts §172.4: the switch Washdown crew. A kind this build does not know reads as off, and
  // an edit that leaves the switch alone writes nothing about it.
  const wasCrew = team !== null && isWashdownCrew(team);
  const [crew, setCrew] = useState(wasCrew);
  const [problem, setProblem] = useState<TeamNameProblem | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const candidates = useMemberCandidates(scope);
  // Members no longer on the team's site keep their place until the person unticks them.
  const shown = useMemo(() => {
    const all = [...new Set([...candidates, ...members])];
    return all.sort((a, b) => (names.get(a) ?? a).localeCompare(names.get(b) ?? b));
  }, [candidates, members, names]);
  const scopeOptions = team && !scopes.includes(team.site_id) ? [team.site_id, ...scopes] : scopes;

  const problemText: Record<TeamNameProblem, string> = {
    empty: t`The name cannot be empty.`,
    too_long: t`At most ${TEAM_NAME_MAX} characters.`,
    taken: t`There is already a team with this name here.`,
  };

  function toggle(id: string, on: boolean): void {
    setFailure(null);
    setMembers((list) =>
      on ? [...list.filter((x) => x !== id), id] : list.filter((x) => x !== id),
    );
    if (!on && lead === id) setLead("");
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const clean = name.trim().replace(/\s+/g, " ");
    const found = teamNameProblem(clean, teams, scope, team?.id ?? null);
    setProblem(found);
    if (found) return;
    if (members.length > TEAM_MEMBERS_MAX) {
      setFailure(t`A team has at most ${TEAM_MEMBERS_MAX} members.`);
      return;
    }
    const leadId = lead !== "" && members.includes(lead) ? lead : null;
    setBusy(true);
    setFailure(null);
    try {
      if (team === null) {
        await sync.write({
          entity: "team",
          kind: "create",
          payload: {
            name: clean,
            site_id: scope,
            member_ids: members,
            lead_id: leadId,
            // a plain team writes no kind, so its payload stays the one an older server takes
            ...(crew ? { kind: "washdown" } : {}),
          },
        });
      } else {
        // Only what changed (the UI never sends whole forms).
        const patch: Record<string, unknown> = {};
        if (clean !== team.name) patch.name = clean;
        if (scope !== team.site_id) patch.site_id = scope;
        if (JSON.stringify(members) !== JSON.stringify(team.member_ids)) patch.member_ids = members;
        if (leadId !== team.lead_id) patch.lead_id = leadId;
        if (crew !== wasCrew) patch.kind = crew ? "washdown" : null;
        if (Object.keys(patch).length > 0) {
          await sync.write({ entity: "team", entity_id: team.id, kind: "update", payload: patch });
        }
      }
      onDone();
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="settings__form settings__panel"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={team ? t`Edit team` : t`New team`}
      data-testid="team-form"
    >
      <h2 className="settings__subtitle">{team ? t`Edit team` : t`New team`}</h2>
      <Field label={t`Name`} htmlFor={ids.name} error={problem ? problemText[problem] : undefined}>
        <Input
          id={ids.name}
          value={name}
          maxLength={TEAM_NAME_MAX}
          invalid={problem !== null}
          disabled={busy}
          placeholder={t`e.g. Mechanics`}
          data-testid="team-name"
          onChange={(e) => {
            setName(e.target.value);
            setProblem(null);
            setFailure(null);
          }}
        />
      </Field>
      <Field
        label={t`Scope`}
        htmlFor={ids.scope}
        hint={t`A team of the whole organization can take work orders of every site.`}
      >
        <Select
          id={ids.scope}
          value={scope ?? ORG}
          disabled={busy}
          data-testid="team-scope"
          onChange={(e) => {
            setScope(e.target.value === ORG ? null : e.target.value);
            setProblem(null);
            setFailure(null);
          }}
        >
          {scopeOptions.map((s) => (
            <option key={s ?? ORG} value={s ?? ORG}>
              {scopeName(s)}
            </option>
          ))}
        </Select>
      </Field>
      <fieldset className="ui-field" data-testid="team-members">
        <legend className="ui-field__label">
          <Trans>Members</Trans>
        </legend>
        {shown.length === 0 ? (
          <p className="ui-muted">
            <Trans>Nobody on this site yet.</Trans>
          </p>
        ) : (
          <ul className="wo-cost__picks">
            {shown.map((id) => (
              <li key={id}>
                <label className="settings__check wo-cost__pick">
                  <input
                    type="checkbox"
                    checked={members.includes(id)}
                    disabled={busy}
                    onChange={(e) => toggle(id, e.target.checked)}
                  />
                  {names.get(id) ?? t`Unknown person`}
                </label>
              </li>
            ))}
          </ul>
        )}
      </fieldset>
      <Field label={t`Team lead`} htmlFor={ids.lead} optional={t`optional`}>
        <Select
          id={ids.lead}
          value={members.includes(lead) ? lead : ""}
          disabled={busy || members.length === 0}
          data-testid="team-lead"
          onChange={(e) => setLead(e.target.value)}
        >
          <option value="">{t`No lead`}</option>
          {members.map((id) => (
            <option key={id} value={id}>
              {names.get(id) ?? t`Unknown person`}
            </option>
          ))}
        </Select>
      </Field>
      {/* Contracts §172.4: the crew's members' Home lists the machines with a washdown checklist. */}
      <div className="ui-field" data-testid="team-washdown-field">
        <label className="settings__check" htmlFor={ids.crew}>
          <input
            id={ids.crew}
            type="checkbox"
            checked={crew}
            disabled={busy}
            aria-describedby={`${ids.crew}-hint`}
            data-testid="team-washdown"
            onChange={(e) => {
              setCrew(e.target.checked);
              setFailure(null);
            }}
          />
          <Trans>Washdown crew</Trans>
        </label>
        <div id={`${ids.crew}-hint`} className="ui-field__hint">
          <Trans>
            Its members' Home lists the machines with a washdown checklist and what was washed
            today.
          </Trans>
        </div>
      </div>
      {failure ? (
        <p className="ui-field__error" role="alert">
          <Trans>The team could not be saved: {failure}</Trans>
        </p>
      ) : null}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy} data-testid="team-save">
          {team ? t`Save team` : t`Add team`}
        </Button>
        <Button disabled={busy} onClick={onDone}>
          {t`Cancel`}
        </Button>
      </div>
    </form>
  );
}
