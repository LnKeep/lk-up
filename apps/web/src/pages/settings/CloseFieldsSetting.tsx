// Settings → Organization → Closing a work order (contracts §41): the fields a work order needs
// before Done — the built-in cause, action, category, asset and assignee as checkboxes, and every
// work-order custom field with its `required_on_close` toggle. Toggling a custom field writes
// both the org's `settings.required_close_fields` (`cf:<id>`) and the definition's flag, so the
// two never drift; the other keys of `settings` ride along unchanged. Administrators change it,
// managers see it.

import { Trans, useLingui } from "@lingui/react/macro";
import { customCloseRef } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { useId, useState } from "react";
import {
  REQUIRED_CLOSE_BUILTIN_ORDER,
  requiredCloseNames,
  toggleCloseName,
} from "../../lib/custom-fields.ts";
import { useCustomFieldDefs } from "../../lib/custom-fields.tsx";
import { useFieldLabels } from "../../lib/field-labels.tsx";
import { useSync } from "../../sync/context.tsx";

function rawSettings(org: EditableState): Record<string, unknown> {
  const raw = org.fields.settings;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
}

export function CloseFieldsSetting({ org, disabled }: { org: EditableState; disabled: boolean }) {
  const { t } = useLingui();
  const sync = useSync();
  const fieldLabel = useFieldLabels();
  const defs = useCustomFieldDefs().live("work_order");
  const idPrefix = useId();
  const names = requiredCloseNames(org.fields.settings);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle(name: string, on: boolean, defId?: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const settings = rawSettings(org);
      const next = toggleCloseName(names, name, on);
      if (next.length > 0) settings.required_close_fields = next;
      else delete settings.required_close_fields;
      await sync.write({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: Object.keys(settings).length > 0 ? settings : null },
      });
      // Kept in step: the definition's flag says the same as the org's list.
      const def = defs.find((d) => d.id === defId);
      if (def && def.required_on_close !== on) {
        await sync.write({
          entity: "custom_field_def",
          entity_id: def.id,
          kind: "update",
          payload: { required_on_close: on },
        });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset className="settings__close-fields" data-testid="close-fields">
      <legend className="settings__subtitle">
        <Trans>Closing a work order</Trans>
      </legend>
      <p className="ui-muted settings__note">
        <Trans>
          Done waits until each of these fields has a value; the server refuses a work order
          finished without them.
        </Trans>
      </p>
      <ul className="settings__close-list">
        {REQUIRED_CLOSE_BUILTIN_ORDER.map((field) => (
          <li key={field}>
            <label className="settings__check" htmlFor={`${idPrefix}-${field}`}>
              <input
                id={`${idPrefix}-${field}`}
                type="checkbox"
                checked={names.includes(field)}
                disabled={disabled || busy}
                onChange={(e) => void toggle(field, e.target.checked)}
                data-close-field={field}
              />
              {fieldLabel(field)}
            </label>
          </li>
        ))}
        {defs.map((def) => {
          const name = customCloseRef(def.id);
          return (
            <li key={def.id}>
              <label className="settings__check" htmlFor={`${idPrefix}-${def.id}`}>
                <input
                  id={`${idPrefix}-${def.id}`}
                  type="checkbox"
                  checked={names.includes(name)}
                  disabled={disabled || busy}
                  onChange={(e) => void toggle(name, e.target.checked, def.id)}
                  data-close-field={name}
                />
                {def.label}
                <span className="ui-muted settings__close-kind">{t`custom field`}</span>
              </label>
            </li>
          );
        })}
      </ul>
      {error ? (
        <p className="ui-field__error" role="alert">
          {t`The change could not be saved: ${error}`}
        </p>
      ) : null}
    </fieldset>
  );
}
