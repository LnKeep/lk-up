// The "Absorbs" field of the PM schedule form (contracts §98.2): the shorter calendar schedules of
// the same asset and site this one may absorb, as checkboxes. When this schedule makes a work
// order, their dates in its window are skipped and their checklists ride in it as sections. A
// schedule named already that no longer fits (made longer, moved) stays listed so it can be taken
// off. The form keeps the list; the authority judges it (`pm_absorb_invalid`, `pm_absorb_cycle`).

import { Trans, useLingui } from "@lingui/react/macro";
import { useMemo } from "react";
import { absorbOptions } from "../lib/pm-groups.ts";
import { useLive } from "../sync/replica.ts";

export function PmAbsorbsField({
  scheduleId,
  fields,
  value,
  onChange,
  disabled = false,
}: {
  /** The schedule being edited; null for a new one. */
  scheduleId: string | null;
  /** The schedule as the form would write it (its site, asset, interval). */
  fields: Readonly<Record<string, unknown>>;
  value: readonly string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const schedules = useLive("pm_schedule");
  const options = useMemo(
    () => absorbOptions(scheduleId, { ...fields, absorbs_ids: value }, schedules),
    [scheduleId, fields, value, schedules],
  );
  const hasAsset = typeof fields.asset_id === "string" && fields.asset_id !== "";
  return (
    <fieldset className="ui-field wo-form__wide pm-absorbs" data-testid="pm-absorbs">
      <legend className="ui-field__label">
        {t`Absorbs`} <span className="ui-field__opt">{t`optional`}</span>
      </legend>
      <p className="ui-field__hint ui-muted">
        <Trans>
          When this schedule makes its work order, the dates of the schedules ticked here that fall
          within their lead days of it are skipped, and their checklists are added to it.
        </Trans>
      </p>
      {!hasAsset ? (
        <p className="ui-field__hint ui-muted">
          <Trans>Pick the asset first: a schedule absorbs shorter ones of the same asset.</Trans>
        </p>
      ) : options.length === 0 ? (
        <p className="ui-field__hint ui-muted" data-testid="pm-absorbs-none">
          <Trans>No shorter schedule of this asset to absorb.</Trans>
        </p>
      ) : (
        <div className="pm-absorbs__list">
          {options.map((o) => (
            <label key={o.id} className="pm-checklist__check" data-testid="pm-absorbs-option">
              <input
                type="checkbox"
                checked={value.includes(o.id)}
                disabled={disabled}
                onChange={(e) =>
                  onChange(e.target.checked ? [...value, o.id] : value.filter((id) => id !== o.id))
                }
              />
              <span>{o.title}</span>
            </label>
          ))}
        </div>
      )}
    </fieldset>
  );
}
