// `/settings/skills` (plan 6.1 П2; contracts §87.1): the skills a person may be certified for and a
// work order or a PM schedule may require — «Forklift», «Welding», «LOTO». Managers add, rename and
// delete them — a skill of one site (a manager there) or of the whole organization (a manager
// anywhere); everyone else sees the list read-only. Each change is one `skill` op through the sync
// queue. A deleted skill stays in the replica, so certificates and work orders keep its name.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, Field, Input, PageHeader, Select } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import {
  mayEditSkill,
  requiredSkillsOf,
  SKILL_NAME_MAX,
  type SkillNameProblem,
  type SkillRow,
  skillNameProblem,
  skillScopes,
  useCertifications,
  useSkills,
} from "../../lib/skills.ts";
import { isOpenWork, statusOf, useSiteNames } from "../../lib/work-orders.tsx";
import { useSync } from "../../sync/context.tsx";
import { useActor, useLive, usePendingKeys } from "../../sync/replica.ts";
import { AdminTable, SyncStateBadge } from "./shared.tsx";

/** The scope select's value for the whole organization (a site id is a ULID, never this). */
const ORG = "org";

export function SkillsPage() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  if (actor === null) {
    return (
      <>
        <PageHeader title={t`Skills`} />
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
  return <SkillsScreen />;
}

/** Open work orders that require each skill id. */
function useOpenWorkBySkill(): Map<string, number> {
  const orders = useLive("work_order");
  return useMemo(() => {
    const counts = new Map<string, number>();
    for (const wo of orders) {
      if (!isOpenWork(statusOf(wo))) continue;
      for (const id of requiredSkillsOf(wo.fields)) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }, [orders]);
}

type Editing = { kind: "new" } | { kind: "edit"; skill: SkillRow } | null;

function SkillsScreen() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const data = useSkills();
  const certs = useCertifications();
  const sites = useSiteNames();
  const pending = usePendingKeys();
  const open = useOpenWorkBySkill();
  const scopes = skillScopes(actor);
  const [editing, setEditing] = useState<Editing>(null);
  const [deleting, setDeleting] = useState<SkillRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const holders = useMemo(() => {
    const counts = new Map<string, Set<string>>();
    for (const c of certs) {
      const set = counts.get(c.skill_id) ?? new Set<string>();
      set.add(c.person_id);
      counts.set(c.skill_id, set);
    }
    return counts;
  }, [certs]);

  const scopeName = (siteId: string | null) =>
    siteId === null ? t`Whole organization` : (sites.get(siteId) ?? t`Another site`);

  async function remove(skill: SkillRow): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await sync.write({ entity: "skill", entity_id: skill.id, kind: "delete", payload: {} });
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
        title={t`Skills`}
        description={t`What people are certified for and what a work order may require.`}
      />
      {scopes.length > 0 && editing === null ? (
        <p className="settings__form-actions">
          <Button
            variant="primary"
            data-testid="skill-new"
            onClick={() => setEditing({ kind: "new" })}
          >
            <Trans>New skill</Trans>
          </Button>
        </p>
      ) : null}
      {editing !== null ? (
        <SkillForm
          key={editing.kind === "edit" ? editing.skill.id : "new"}
          skill={editing.kind === "edit" ? editing.skill : null}
          scopes={scopes}
          skills={data.all}
          scopeName={scopeName}
          onDone={() => setEditing(null)}
        />
      ) : null}
      <section className="wo__section" aria-labelledby="skills-title" data-testid="skills">
        <h2 id="skills-title" className="wo__section-title">
          <Trans>Skills</Trans>
        </h2>
        <AdminTable
          caption={t`Skills`}
          empty={
            scopes.length > 0
              ? t`No skills yet. Add one: Forklift, Welding, Lockout / tagout.`
              : t`No skills yet.`
          }
          rows={data.live}
          rowKey={(r) => r.id}
          columns={[
            {
              key: "name",
              header: t`Name`,
              render: (r) => (
                <span className="categories__label" data-testid="skill-name-cell">
                  {r.name}
                  {pending.has(`skill/${r.id}`) ? <SyncStateBadge pending /> : null}
                </span>
              ),
            },
            { key: "scope", header: t`Scope`, render: (r) => scopeName(r.site_id) },
            {
              key: "people",
              header: t`Certified people`,
              align: "end",
              render: (r) => <span className="ui-mono">{holders.get(r.id)?.size ?? 0}</span>,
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
                mayEditSkill(actor, r) ? (
                  <span className="settings__badges">
                    <Button
                      size="sm"
                      disabled={busy || editing !== null}
                      onClick={() => setEditing({ kind: "edit", skill: r })}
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
          data-testid="skill-delete"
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
              _0="No open work order requires it."
              one="# open work order requires it."
              other="# open work orders require it."
            />{" "}
            <Trans>
              Certificates and work orders keep its name, marked as removed; nobody is warned about
              it any more.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </>
  );
}

function SkillForm({
  skill,
  scopes,
  skills,
  scopeName,
  onDone,
}: {
  /** The skill being edited; null for a new one. */
  skill: SkillRow | null;
  /** Where this person may keep a skill: null = the whole organization, else a site id. */
  scopes: ReadonlyArray<string | null>;
  skills: readonly SkillRow[];
  scopeName: (siteId: string | null) => string;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const ids = { name: useId(), scope: useId() };
  const firstScope = scopes.includes(null) ? null : (scopes[0] ?? null);
  const [name, setName] = useState(skill?.name ?? "");
  const [scope, setScope] = useState<string | null>(skill ? skill.site_id : firstScope);
  const [problem, setProblem] = useState<SkillNameProblem | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const scopeOptions =
    skill && !scopes.includes(skill.site_id) ? [skill.site_id, ...scopes] : scopes;

  const problemText: Record<SkillNameProblem, string> = {
    empty: t`The name cannot be empty.`,
    too_long: t`At most ${SKILL_NAME_MAX} characters.`,
    taken: t`There is already a skill with this name here.`,
  };

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const clean = name.trim().replace(/\s+/g, " ");
    const found = skillNameProblem(clean, skills, scope, skill?.id ?? null);
    setProblem(found);
    if (found) return;
    setBusy(true);
    setFailure(null);
    try {
      if (skill === null) {
        await sync.write({
          entity: "skill",
          kind: "create",
          payload: { name: clean, site_id: scope },
        });
      } else {
        const patch: Record<string, unknown> = {};
        if (clean !== skill.name) patch.name = clean;
        if (scope !== skill.site_id) patch.site_id = scope;
        if (Object.keys(patch).length > 0) {
          await sync.write({
            entity: "skill",
            entity_id: skill.id,
            kind: "update",
            payload: patch,
          });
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
      aria-label={skill ? t`Edit skill` : t`New skill`}
      data-testid="skill-form"
    >
      <h2 className="settings__subtitle">{skill ? t`Edit skill` : t`New skill`}</h2>
      <Field label={t`Name`} htmlFor={ids.name} error={problem ? problemText[problem] : undefined}>
        <Input
          id={ids.name}
          value={name}
          maxLength={SKILL_NAME_MAX}
          invalid={problem !== null}
          disabled={busy}
          placeholder={t`e.g. Forklift`}
          data-testid="skill-name"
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
        hint={t`A skill of the whole organization can be required on work orders of every site.`}
      >
        <Select
          id={ids.scope}
          value={scope ?? ORG}
          disabled={busy}
          data-testid="skill-scope"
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
      {failure ? (
        <p className="ui-field__error" role="alert">
          <Trans>The skill could not be saved: {failure}</Trans>
        </p>
      ) : null}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy} data-testid="skill-save">
          {skill ? t`Save skill` : t`Add skill`}
        </Button>
        <Button disabled={busy} onClick={onDone}>
          {t`Cancel`}
        </Button>
      </div>
    </form>
  );
}
