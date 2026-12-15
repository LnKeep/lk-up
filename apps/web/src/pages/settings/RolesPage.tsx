// `/settings/roles` (contracts §118.9), administrators: the five built-in roles as they are (not
// editable) and the organization's own — a base role with some things taken away. A custom role
// never gives more than its base role; what a person may *read* follows the base role (a role does
// not hide records or fields), and the page says so. Add role and the role page are `RolePage.tsx`.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { SWITCH_OFFERED } from "@lkup/schema";
import { Button, PageHeader } from "@lkup/ui";
import { Link, useNavigate } from "react-router";
import { useCustomRoles, useRoleHolders } from "../../lib/use-custom-roles.ts";
import { usePendingKeys } from "../../sync/replica.ts";
import { AdminGate, AdminTable, SyncStateBadge, useRoleLabels } from "./shared.tsx";

export function RolesPage() {
  return (
    <AdminGate>
      <RolesScreen />
    </AdminGate>
  );
}

/** The one line of each built-in role (contracts §118.9). */
function useBuiltInLines(): Array<{ role: string; label: string; line: string }> {
  const { t } = useLingui();
  const labels = useRoleLabels();
  return [
    {
      role: "viewer",
      label: labels.viewer,
      line: t`Sees everything on their sites, changes nothing.`,
    },
    {
      role: "operator",
      label: labels.operator,
      line: t`Reports problems, works the work orders given to them, records stops. No parts, no PM.`,
    },
    {
      role: "technician",
      label: labels.technician,
      line: t`Works any work order of their sites, uses parts, adds documents, drafts purchase orders.`,
    },
    {
      role: "manager",
      label: labels.manager,
      line: t`Everything on their sites: plans PM, approves, triages requests, keeps assets, parts, vendors and stock.`,
    },
    {
      role: "admin",
      label: labels.admin,
      line: t`Everything, everywhere, plus people, sites and settings. Custom roles cannot be built on it.`,
    },
  ];
}

function RolesScreen() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const roles = useCustomRoles();
  const holders = useRoleHolders();
  const pending = usePendingKeys();
  const labels = useRoleLabels();
  const builtIn = useBuiltInLines();
  return (
    <>
      <PageHeader
        title={t`Roles`}
        description={t`The built-in roles, and your own: a base role with some things taken away.`}
        actions={
          <Button
            variant="primary"
            onClick={() => navigate("/settings/roles/new")}
            data-testid="role-add"
          >
            <Trans>Add role</Trans>
          </Button>
        }
      />
      <section className="wo__section" aria-labelledby="roles-builtin-title">
        <h2 id="roles-builtin-title" className="wo__section-title">
          <Trans>Built in</Trans>
        </h2>
        <ul className="roles__builtin" data-testid="roles-builtin">
          {builtIn.map((r) => (
            <li key={r.role} data-role={r.role}>
              <strong>{r.label}</strong> — {r.line}
            </li>
          ))}
        </ul>
      </section>
      <section className="wo__section" aria-labelledby="roles-own-title" data-testid="roles-own">
        <h2 id="roles-own-title" className="wo__section-title">
          <Trans>Your roles</Trans>
        </h2>
        <p className="ui-muted settings__note">
          <Trans>
            A custom role only takes things away from its base role. It never gives more.
          </Trans>
        </p>
        <p className="ui-muted settings__note">
          <Trans>
            What a person can see follows their base role: a custom role does not hide records or
            fields. Hiding costs and prices from a role is only for the screens and files.
          </Trans>
        </p>
        <AdminTable
          caption={t`Your roles`}
          empty={t`No roles of your own yet.`}
          rows={roles.live}
          rowKey={(r) => r.id}
          columns={[
            {
              key: "name",
              header: t`Name`,
              render: (r) => (
                <span data-testid="role-row">
                  <Link to={`/settings/roles/${r.id}`}>{r.name}</Link>
                  {pending.has(`custom_role/${r.id}`) ? <SyncStateBadge pending /> : null}
                </span>
              ),
            },
            { key: "base", header: t`Base role`, render: (r) => labels[r.base_role] },
            {
              key: "taken",
              header: t`Taken away`,
              phone: "labeled",
              render: (r) => (
                <Plural
                  value={r.switches.filter((k) => SWITCH_OFFERED[k]).length}
                  _0="Nothing taken away"
                  one="# thing taken away"
                  other="# things taken away"
                />
              ),
            },
            {
              key: "people",
              header: t`People`,
              phone: "labeled",
              align: "end",
              mono: true,
              render: (r) => new Set((holders.get(r.id) ?? []).map((h) => h.person)).size,
            },
          ]}
        />
      </section>
    </>
  );
}
