// `/settings/modules` (contracts §95.1): every module switch with its one line — the core always
// on, the optional areas one switch each. Managers see the state, the administrator changes it.

import { Trans, useLingui } from "@lingui/react/macro";
import { EmptyState, PageHeader } from "@lkup/ui";
import { useLive, useRole } from "../../sync/replica.ts";
import { ModulesSetting } from "./ModulesSetting.tsx";
import { RoleGate } from "./shared.tsx";

export function ModulesPage() {
  return (
    <RoleGate minimum="manager">
      <ModulesScreen />
    </RoleGate>
  );
}

function ModulesScreen() {
  const { t } = useLingui();
  const org = useLive("org")[0];
  const role = useRole();
  return (
    <>
      <PageHeader
        title={t`Modules`}
        description={t`What this plant uses: the core and the optional areas, each on or off.`}
      />
      {org ? (
        <ModulesSetting org={org} disabled={role !== "admin"} />
      ) : (
        <EmptyState
          title={<Trans>No organization yet</Trans>}
          description={<Trans>The server seeds one on its first run; sync and try again.</Trans>}
        />
      )}
    </>
  );
}
