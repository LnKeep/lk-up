// Contracts §95.1: a page of a module turned off for the organization says so instead of
// opening — the module's name, that the data is kept, and for a manager and up the way to
// Settings → Modules. One gate around the shell's outlet (`MODULE_ROUTES` decides which pages are
// whose), so no page of a module needs its own check; Parts keeps its `PartsGate` (contracts §45).

import { Trans, useLingui } from "@lingui/react/macro";
import type { OrgModule } from "@lkup/schema";
import { EmptyState, PageHeader } from "@lkup/ui";
import type { ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { closedModuleAt } from "../lib/module-routes.ts";
import { useModuleWords } from "../lib/module-words.ts";
import { useModules } from "../lib/modules.ts";
import { atLeast } from "../pages/settings/shared.tsx";
import { useRole } from "../sync/replica.ts";

export function ModuleGate({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const modules = useModules();
  const closed = closedModuleAt(pathname, modules);
  return closed === null ? children : <ModuleOff module={closed} />;
}

function ModuleOff({ module }: { module: OrgModule }) {
  const { t } = useLingui();
  const role = useRole();
  const words = useModuleWords()[module];
  const name = words.name;
  return (
    <div data-testid="module-off" data-module={module}>
      <PageHeader title={name} />
      <EmptyState
        title={<Trans>{name} is turned off for this organization</Trans>}
        description={
          <Trans>
            Its screens and sections are hidden. Nothing is deleted: turned on again, everything is
            as it was.
          </Trans>
        }
        action={
          atLeast(role, "manager") ? (
            <Link to="/settings/modules" className="ui-btn ui-btn--secondary">
              {t`Turn it on in Settings`}
            </Link>
          ) : undefined
        }
      />
    </div>
  );
}
