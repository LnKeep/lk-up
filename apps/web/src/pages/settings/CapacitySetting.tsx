// Settings → Organization → **Planning** (contracts §81.1): the hours per week of a person who has
// none of their own (`org.settings.weekly_capacity_hours`, absent = 40) and the working days that
// share them (`work_days`, ISO weekdays, absent = Monday–Friday). The calendar's Team week and the
// Technician load report read them. The administrator changes them; a manager sees them. The
// other keys of `settings` ride along unchanged; the defaults remove their keys.

import { Trans, useLingui } from "@lingui/react/macro";
import {
  WEEKLY_CAPACITY_HOURS_DEFAULT,
  WEEKLY_CAPACITY_HOURS_MAX,
  WORK_DAYS_DEFAULT,
  weeklyCapacityHoursOf,
  workDaysOf,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Input } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { useSync } from "../../sync/context.tsx";
import { SyncStateBadge } from "./shared.tsx";

/** Typed default hours (`40`, `37.5`, `37,5`), 0–168; null when not a number in range. */
export function parseOrgHours(text: string): number | null {
  const s = text.trim().replace(",", ".");
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return null;
  const hours = Number(s);
  return hours <= WEEKLY_CAPACITY_HOURS_MAX ? hours : null;
}

/** `settings` with the hours and days set; the defaults remove their keys. */
export function withCapacity(
  settings: Record<string, unknown>,
  hours: number,
  days: readonly number[],
): Record<string, unknown> | null {
  const next = { ...settings };
  delete next.weekly_capacity_hours;
  delete next.work_days;
  if (hours !== WEEKLY_CAPACITY_HOURS_DEFAULT) next.weekly_capacity_hours = hours;
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  if (sorted.join(",") !== WORK_DAYS_DEFAULT.join(",")) next.work_days = sorted;
  return Object.keys(next).length > 0 ? next : null;
}

function rawSettings(org: EditableState): Record<string, unknown> {
  const raw = org.fields.settings;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
}

/** A Monday in UTC: weekday names through `Intl`, ISO order. */
const MONDAY = Date.UTC(2026, 0, 5, 12);

export function CapacitySetting({
  org,
  pending,
  disabled,
}: {
  org: EditableState;
  pending: boolean;
  disabled: boolean;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const hoursId = useId();
  const currentHours = weeklyCapacityHoursOf(org.fields.settings);
  const currentDays = workDaysOf(org.fields.settings);
  const [typed, setTyped] = useState<string | null>(null);
  const [days, setDays] = useState<number[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const shown = typed ?? String(currentHours);
  const shownDays = days ?? currentDays;
  const changed =
    shown.trim() !== String(currentHours) || shownDays.join(",") !== currentDays.join(",");
  const weekday = new Intl.DateTimeFormat(i18n.locale, { weekday: "short", timeZone: "UTC" });

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const hours = parseOrgHours(shown);
    if (hours === null) {
      setError(t`Enter hours from 0 to ${WEEKLY_CAPACITY_HOURS_MAX}.`);
      return;
    }
    if (shownDays.length === 0) {
      setError(t`Choose at least one working day.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: withCapacity(rawSettings(org), hours, shownDays) },
      });
      setTyped(null);
      setDays(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="settings__form"
      onSubmit={(e) => void onSubmit(e)}
      noValidate
      aria-label={t`Planning`}
      data-testid="capacity-setting"
    >
      <h3 className="settings__subtitle">
        <Trans>Planning</Trans>
      </h3>
      <Field
        label={t`Hours per week`}
        htmlFor={hoursId}
        hint={t`For people without their own hours (Settings → People).`}
        error={error ?? undefined}
      >
        <Input
          id={hoursId}
          className="ui-mono"
          value={shown}
          inputMode="decimal"
          maxLength={6}
          size={6}
          disabled={disabled || busy}
          invalid={error !== null}
          onChange={(e) => {
            setTyped(e.target.value);
            setError(null);
          }}
          data-testid="capacity-hours"
        />
      </Field>
      <fieldset className="settings__days" disabled={disabled || busy}>
        <legend>
          <Trans>Working days</Trans>
        </legend>
        {[1, 2, 3, 4, 5, 6, 7].map((d) => (
          <label key={d} className="settings__check">
            <input
              type="checkbox"
              checked={shownDays.includes(d)}
              onChange={(e) => {
                setError(null);
                setDays(
                  e.target.checked
                    ? [...shownDays, d].sort((a, b) => a - b)
                    : shownDays.filter((x) => x !== d),
                );
              }}
              data-testid={`capacity-day-${d}`}
            />
            {weekday.format(MONDAY + (d - 1) * 86_400_000)}
          </label>
        ))}
      </fieldset>
      {disabled ? null : (
        <div className="settings__form-actions">
          <Button
            type="submit"
            variant="primary"
            disabled={busy || !changed}
            data-testid="capacity-save"
          >
            <Trans>Save</Trans>
          </Button>
          <SyncStateBadge pending={pending} />
        </div>
      )}
    </form>
  );
}
