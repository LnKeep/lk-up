// Settings → Devices → Stations (contracts §90): what a station shows before sign-in — big tiles
// with the site's people or only a PIN pad — and the minutes without a touch after which it signs
// its person out, `org.settings.station_mode` and `station_idle_min` (1–240, absent = 10). The
// other keys of `settings` ride along unchanged; the defaults remove their key.

import { Trans, useLingui } from "@lingui/react/macro";
import {
  STATION_IDLE_MIN_DEFAULT,
  STATION_IDLE_MIN_MAX,
  STATION_IDLE_MIN_MIN,
  type StationMode,
  stationIdleMin,
  stationModeOf,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Input, Select } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { onlyWithModule } from "../../components/ModuleOnly.tsx";
import { useSync } from "../../sync/context.tsx";
import { SyncStateBadge } from "./shared.tsx";

/** The typed idle time as whole minutes in range, or null. */
export function parseIdleMin(text: string): number | null {
  const s = text.trim();
  if (!/^\d{1,3}$/.test(s)) return null;
  const min = Number(s);
  return min >= STATION_IDLE_MIN_MIN && min <= STATION_IDLE_MIN_MAX ? min : null;
}

/** `settings` with the station keys set; the defaults remove them. */
export function withStationSettings(
  settings: Record<string, unknown>,
  idleMin: number,
  mode: StationMode,
): Record<string, unknown> | null {
  const next = { ...settings };
  delete next.station_idle_min;
  delete next.station_mode;
  if (idleMin !== STATION_IDLE_MIN_DEFAULT) next.station_idle_min = idleMin;
  if (mode !== "tiles") next.station_mode = mode;
  return Object.keys(next).length > 0 ? next : null;
}

function rawSettings(org: EditableState): Record<string, unknown> {
  const raw = org.fields.settings;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
}

function StationSettingBody({ org, pending }: { org: EditableState; pending: boolean }) {
  const { t } = useLingui();
  const sync = useSync();
  const idleId = useId();
  const modeId = useId();
  const currentIdle = stationIdleMin(org.fields.settings);
  const currentMode = stationModeOf(org.fields.settings);
  const [typed, setTyped] = useState<string | null>(null);
  const [mode, setMode] = useState<StationMode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const shownIdle = typed ?? String(currentIdle);
  const shownMode = mode ?? currentMode;
  const changed = shownIdle.trim() !== String(currentIdle) || shownMode !== currentMode;

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const idle = parseIdleMin(shownIdle);
    if (idle === null) {
      setError(
        t`Enter a whole number of minutes from ${STATION_IDLE_MIN_MIN} to ${STATION_IDLE_MIN_MAX}.`,
      );
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: withStationSettings(rawSettings(org), idle, shownMode) },
      });
      setTyped(null);
      setMode(null);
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
      aria-label={t`Stations`}
      data-testid="station-setting"
    >
      <Field
        label={t`Before sign-in a station shows`}
        htmlFor={modeId}
        hint={t`The PIN pad shows no names; the PIN alone says who it is, so two people of a site must not share a PIN.`}
      >
        <Select
          id={modeId}
          value={shownMode}
          disabled={busy}
          onChange={(e) => setMode(e.target.value === "pad" ? "pad" : "tiles")}
          data-testid="station-mode"
        >
          <option value="tiles">{t`Tiles with the people of the site`}</option>
          <option value="pad">{t`A PIN pad only`}</option>
        </Select>
      </Field>
      <Field
        label={t`Sign out after no touch for`}
        htmlFor={idleId}
        hint={t`A person is also signed out 12 hours after signing in.`}
        error={error ?? undefined}
      >
        <span className="settings__file-limit-row">
          <Input
            id={idleId}
            className="ui-mono"
            value={shownIdle}
            inputMode="numeric"
            maxLength={3}
            size={4}
            disabled={busy}
            invalid={error !== null}
            onChange={(e) => {
              setTyped(e.target.value);
              setError(null);
            }}
            data-testid="station-idle"
          />{" "}
          <span>
            <Trans>min</Trans>
          </span>
        </span>
      </Field>
      <div className="settings__form-actions">
        <Button
          type="submit"
          variant="primary"
          disabled={busy || !changed}
          data-testid="station-setting-save"
        >
          <Trans>Save</Trans>
        </Button>
        <SyncStateBadge pending={pending} />
      </div>
    </form>
  );
}

/** Contracts §95.1: only while the stations module is on. */
export const StationSetting = onlyWithModule("stations", StationSettingBody);
