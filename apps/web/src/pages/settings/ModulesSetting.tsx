// The module switches (contracts §45 item 6, §95.1) of Settings → Modules: the core first (work
// orders, assets and requests — always on, no switch), then one switch per optional module with
// its one line. `org.settings.modules` is written like the other settings — the whole `settings`
// object back through `useSync().write`, the other keys riding along — by an admin; managers see
// the state. Off hides the module everywhere (its menu entry, pages, sections, Settings cards and
// help) and touches no data; absent = on (decision 2 of Part VIII), so an organization made before
// §95 keeps everything, while a new one starts with the core only.

import { Trans, useLingui } from "@lingui/react/macro";
import { ORG_MODULES, type OrgModule } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { StatusBadge } from "@lkup/ui";
import { useId, useState } from "react";
import { useModuleWords } from "../../lib/module-words.ts";
import { hasLabourIn, modulesOf, withModule } from "../../lib/modules.ts";
import { useSync } from "../../sync/context.tsx";
import { useStore } from "../../sync/replica.ts";

/** `org.settings` as stored: one JSON field, so every edit writes the whole object back. */
function rawSettings(org: EditableState): Record<string, unknown> {
  const raw = org.fields.settings;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
}

export function ModulesSetting({ org, disabled }: { org: EditableState; disabled: boolean }) {
  const { t } = useLingui();
  const sync = useSync();
  const baseId = useId();
  const words = useModuleWords();
  const store = useStore();
  // Contracts §156.2: People reports reads as on when the plant has labour but no stored switch.
  const modules = modulesOf(org.fields.settings, () => hasLabourIn(store));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function setModule(key: OrgModule, on: boolean): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: withModule(rawSettings(org), key, on, modules.people_reports) },
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="settings__modules"
      aria-labelledby="modules-title"
      data-testid="modules-setting"
    >
      <h2 id="modules-title" className="settings__title">
        <Trans>Modules</Trans>
      </h2>
      <p className="ui-muted settings__note">
        <Trans>
          Turn on only what your plant uses; the rest stays out of the menus, pages and help. A
          module turned off keeps its data: on again, everything is as it was.
        </Trans>
      </p>
      <ul className="settings__module-list">
        <li className="settings__module" data-testid="module-core">
          <span className="settings__module-name">
            <Trans>Work orders, assets and requests</Trans>
            <StatusBadge tone="run">{t`Always on`}</StatusBadge>
          </span>
          <span className="ui-muted settings__module-line">
            <Trans>The core: machines, the work on them and the problems people report.</Trans>
          </span>
        </li>
        {ORG_MODULES.map((key) => {
          const id = `${baseId}-${key}`;
          return (
            <li key={key} className="settings__module">
              <label className="settings__check" htmlFor={id}>
                <input
                  id={id}
                  type="checkbox"
                  checked={modules[key]}
                  disabled={disabled || busy}
                  onChange={(e) => void setModule(key, e.target.checked)}
                  aria-describedby={`${id}-line`}
                  data-testid={`module-${key}`}
                />
                {words[key].name}
              </label>
              <span id={`${id}-line`} className="ui-muted settings__module-line">
                {words[key].line}
              </span>
            </li>
          );
        })}
      </ul>
      {disabled ? (
        <p className="ui-muted settings__note">
          <Trans>Only an administrator turns modules on and off.</Trans>
        </p>
      ) : null}
      {error ? (
        <p className="ui-field__error" role="alert">
          {t`The change could not be saved: ${error}`}
        </p>
      ) : null}
    </section>
  );
}
