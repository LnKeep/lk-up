// `/settings/people` (plan 4.1, 5.5, 5.8): everyone in the organization from the replica, their
// role on each site, and "Add person" — a `person.create` followed by a `membership.create`
// through `useSync().write` (the person id is minted locally so the membership can name it).
// Contracts §186.1: **Add person** («Add» on a phone) is the header's one button; Import CSV is
// beside it from 900 px and, below, a row of the rail's ⋯ (the page has no filter bar).

import { Trans, useLingui } from "@lingui/react/macro";
import {
  isPersonRemoved,
  isWeeklyCapacityMin,
  ROLES,
  type Role,
  weeklyCapacityHoursOf,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Input, PageHeader, Select, StatusBadge } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { Link, useNavigate } from "react-router";
import { PersonSkillsCell, usePeopleSkills } from "../../components/Certifications.tsx";
import { HeaderPrimary, narrowOnly } from "../../components/HeaderPrimary.tsx";
import { type RoleChoice, RoleSelect } from "../../components/RoleSelect.tsx";
import { isContractor } from "../../lib/contractor-links.ts";
import { useOrgSettings } from "../../lib/custom-fields.tsx";
import { useCustomRoles } from "../../lib/use-custom-roles.ts";
import { useSync } from "../../sync/context.tsx";
import {
  fieldString,
  isRole,
  useLive,
  usePendingKeys,
  useReplica,
  useRole,
} from "../../sync/replica.ts";
import { AdminTable, RoleGate, SyncStateBadge, useRoleLabels, useViewerHint } from "./shared.tsx";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface PersonRow {
  id: string;
  name: string;
  email: string | null;
  removed: boolean;
  pending: boolean;
  /** `custom` is the name of the custom role held there (contracts §118.10), else null. */
  roles: Array<{ site: string; role: Role; custom: string | null }>;
  /** Contracts §81.1: the person's own hours per week (minutes), or null = the default. */
  capacity: number | null;
}

export function PeoplePage() {
  return (
    <RoleGate minimum="manager">
      <PeopleScreen />
    </RoleGate>
  );
}

function PeopleScreen() {
  const { t } = useLingui();
  const roleLabels = useRoleLabels();
  const people = useReplica("person");
  const memberships = useLive("membership");
  const sites = useLive("site");
  const pending = usePendingKeys();
  const peopleSkills = usePeopleSkills();
  const myRole = useRole();
  const canEdit = myRole === "admin";
  const navigate = useNavigate();
  const orgHours = weeklyCapacityHoursOf(useOrgSettings());
  const [query, setQuery] = useState("");
  // A built-in role (matches its custom roles too) or `custom:<id>` (contracts §118.10).
  const [roleFilter, setRoleFilter] = useState<string>("");
  const customRoles = useCustomRoles();
  const [siteFilter, setSiteFilter] = useState("");
  const [showRemoved, setShowRemoved] = useState(false);
  const [adding, setAdding] = useState(false);
  const searchId = useId();
  const roleId = useId();
  const siteId = useId();
  const removedId = useId();

  const siteName = new Map(sites.map((s) => [s.entity_id, fieldString(s, "name") ?? s.entity_id]));
  const rows: PersonRow[] = [];
  for (const p of people) {
    // Contracts §99.2: a contractor is the server's (one per contractor link), not plant staff.
    if (isContractor(p)) continue;
    if (p.cls !== "editable") continue;
    const removed = isPersonRemoved(p.fields);
    if (removed && !showRemoved) continue;
    const name = fieldString(p, "name") ?? "";
    const email = fieldString(p, "email");
    const q = query.trim().toLowerCase();
    if (q && !name.toLowerCase().includes(q) && !(email ?? "").toLowerCase().includes(q)) continue;
    const own = memberships.filter(
      (m) => m.fields.person_id === p.entity_id && isRole(m.fields.role),
    );
    if (
      roleFilter !== "" &&
      !own.some((m) =>
        roleFilter.startsWith("custom:")
          ? m.fields.custom_role_id === roleFilter.slice("custom:".length)
          : m.fields.role === roleFilter,
      )
    )
      continue;
    if (siteFilter !== "" && !own.some((m) => m.fields.site_id === siteFilter)) continue;
    const roles = own
      .map((m) => ({
        site: siteName.get(String(m.fields.site_id)) ?? "?",
        role: m.fields.role as Role,
        custom:
          typeof m.fields.custom_role_id === "string"
            ? (customRoles.byId.get(m.fields.custom_role_id)?.name ?? null)
            : null,
      }))
      .sort((a, b) => a.site.localeCompare(b.site));
    rows.push({
      id: p.entity_id,
      name,
      email,
      removed,
      roles,
      capacity: isWeeklyCapacityMin(p.fields.weekly_capacity_min)
        ? p.fields.weekly_capacity_min
        : null,
      pending:
        pending.has(`person/${p.entity_id}`) ||
        memberships.some(
          (m) => m.fields.person_id === p.entity_id && pending.has(`membership/${m.entity_id}`),
        ),
    });
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));

  return (
    <>
      <PageHeader
        title={t`People`}
        description={t`Who works here, their role on each site, and their invites.`}
        actions={
          canEdit ? (
            <HeaderPrimary
              disabled={adding || sites.length === 0}
              onClick={() => setAdding(true)}
              label={t`Add person`}
              short={t`Add`}
            />
          ) : undefined
        }
        wideActions={
          canEdit ? (
            <Link to="/settings/people/import" className="ui-btn ui-btn--secondary">
              {t`Import CSV`}
            </Link>
          ) : undefined
        }
        menu={
          canEdit
            ? narrowOnly([
                {
                  key: "import",
                  label: t`Import CSV`,
                  onSelect: () => navigate("/settings/people/import"),
                },
              ])
            : undefined
        }
      />
      {adding && canEdit ? <AddPersonForm sites={sites} onDone={() => setAdding(false)} /> : null}
      {!canEdit ? (
        <p className="ui-muted settings__note">
          <Trans>
            Managers see the people of their sites and set their hours per week; other changes are
            made by an administrator.
          </Trans>
        </p>
      ) : null}
      <div className="settings__toolbar">
        <Field label={t`Search`} htmlFor={searchId} className="settings__search">
          <Input
            id={searchId}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t`Name or email`}
          />
        </Field>
        <Field label={t`Role`} htmlFor={roleId}>
          <Select id={roleId} value={roleFilter} onChange={(e) => setRoleFilter(e.target.value)}>
            <option value="">{t`Any role`}</option>
            {ROLES.flatMap((r) => [
              <option key={r} value={r}>
                {roleLabels[r]}
              </option>,
              ...customRoles.live
                .filter((c) => c.base_role === r)
                .map((c) => (
                  <option key={c.id} value={`custom:${c.id}`}>
                    {`${roleLabels[r]} › ${c.name}`}
                  </option>
                )),
            ])}
          </Select>
        </Field>
        <Field label={t`Site`} htmlFor={siteId}>
          <Select id={siteId} value={siteFilter} onChange={(e) => setSiteFilter(e.target.value)}>
            <option value="">{t`Any site`}</option>
            {sites.map((s) => (
              <option key={s.entity_id} value={s.entity_id}>
                {fieldString(s, "name")}
              </option>
            ))}
          </Select>
        </Field>
        <label className="settings__check" htmlFor={removedId}>
          <input
            id={removedId}
            type="checkbox"
            checked={showRemoved}
            onChange={(e) => setShowRemoved(e.target.checked)}
          />
          <Trans>Show removed</Trans>
        </label>
      </div>
      <AdminTable
        caption={t`People`}
        empty={
          query || roleFilter || siteFilter ? t`Nobody matches the search.` : t`No people yet.`
        }
        rows={rows}
        rowKey={(r) => r.id}
        columns={[
          {
            key: "name",
            header: t`Name`,
            render: (r) => <Link to={`/settings/people/${r.id}`}>{r.name}</Link>,
          },
          { key: "email", header: t`Email`, render: (r) => r.email ?? "—" },
          {
            key: "roles",
            header: t`Role`,
            phone: "meta",
            render: (r) =>
              r.roles.length === 0 ? (
                <span className="ui-muted">{t`No site`}</span>
              ) : (
                <ul className="settings__roles">
                  {r.roles.map((m) => (
                    <li key={m.site} title={m.custom ? roleLabels[m.role] : undefined}>
                      {m.custom ?? roleLabels[m.role]} · {m.site}
                    </li>
                  ))}
                </ul>
              ),
          },
          {
            // Contracts §81.1: the hours the calendar plans the person for.
            key: "capacity",
            header: t`Hours per week`,
            phone: "labeled",
            align: "end",
            mono: true,
            render: (r) =>
              r.capacity === null ? (
                <span className="ui-muted" title={t`The organization's default`}>
                  {orgHours}
                </span>
              ) : (
                Math.round((r.capacity / 60) * 100) / 100
              ),
          },
          {
            // Contracts §87.2: each skill with its deciding certificate's state.
            key: "skills",
            header: t`Skills`,
            phone: "labeled",
            render: (r) => <PersonSkillsCell skills={peopleSkills.get(r.id)} />,
          },
          {
            key: "status",
            header: t`Status`,
            phone: "end",
            render: (r) => (
              <span className="settings__badges">
                {r.removed ? (
                  <StatusBadge tone="stop">{t`Removed`}</StatusBadge>
                ) : (
                  <StatusBadge tone="neutral">{t`Active`}</StatusBadge>
                )}
                {r.pending ? <SyncStateBadge pending /> : null}
              </span>
            ),
          },
        ]}
      />
    </>
  );
}

function AddPersonForm({ sites, onDone }: { sites: EditableState[]; onDone: () => void }) {
  const { t } = useLingui();
  const sync = useSync();
  const viewerHint = useViewerHint();
  const ids = { name: useId(), email: useId(), role: useId(), site: useId() };
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [choice, setChoice] = useState<RoleChoice>({ role: "technician", customRoleId: null });
  const role = choice.role;
  const [siteId, setSiteId] = useState(sites[0]?.entity_id ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed === "") return setError(t`The name cannot be empty.`);
    if (email.trim() !== "" && !EMAIL.test(email.trim())) {
      return setError(t`The email address does not look right.`);
    }
    if (!sites.some((s) => s.entity_id === siteId)) return setError(t`Choose a site.`);
    if (!sync.node) return;
    setBusy(true);
    setError(null);
    try {
      const personId = sync.node.node.newId();
      const payload: Record<string, unknown> = { name: trimmed };
      if (email.trim() !== "") payload.email = email.trim();
      await sync.write({ entity: "person", entity_id: personId, kind: "create", payload });
      await sync.write({
        entity: "membership",
        kind: "create",
        payload: {
          person_id: personId,
          site_id: siteId,
          role,
          ...(choice.customRoleId ? { custom_role_id: choice.customRoleId } : {}),
        },
      });
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="settings__form settings__panel"
      onSubmit={onSubmit}
      noValidate
      aria-label={t`New person`}
      data-testid="add-person"
    >
      <h2 className="settings__subtitle">
        <Trans>New person</Trans>
      </h2>
      <Field label={t`Name`} htmlFor={ids.name}>
        <Input
          id={ids.name}
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={200}
          autoFocus
        />
      </Field>
      <Field label={t`Email`} htmlFor={ids.email} optional={t`optional`}>
        <Input
          id={ids.email}
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          autoCapitalize="off"
          autoCorrect="off"
        />
      </Field>
      <Field label={t`Role`} htmlFor={ids.role} hint={role === "viewer" ? viewerHint : undefined}>
        <RoleSelect id={ids.role} value={choice} onChange={setChoice} />
      </Field>
      <Field label={t`Site`} htmlFor={ids.site}>
        <Select id={ids.site} value={siteId} onChange={(e) => setSiteId(e.target.value)}>
          {sites.map((s) => (
            <option key={s.entity_id} value={s.entity_id}>
              {fieldString(s, "name")}
            </option>
          ))}
        </Select>
      </Field>
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy}>
          <Trans>Add</Trans>
        </Button>
        <Button onClick={onDone} disabled={busy}>
          <Trans>Cancel</Trans>
        </Button>
        {error ? (
          <span className="ui-field__error" role="alert">
            {error}
          </span>
        ) : null}
      </div>
    </form>
  );
}
