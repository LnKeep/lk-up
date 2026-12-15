// Settings → People → a person → **Hours per week** (contracts §81.1): how many hours the person
// can be planned for in a week, `person.weekly_capacity_min` in minutes; empty = the
// organization's default (Settings → Organization → Planning). An administrator, and a manager
// of a site the person belongs to, sets it (the matrix's rule); everyone else sees it.

import { Trans, useLingui } from "@lingui/react/macro";
import {
  canWrite,
  isWeeklyCapacityMin,
  WEEKLY_CAPACITY_HOURS_MAX,
  weeklyCapacityHoursOf,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Input } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { useOrgSettings } from "../../lib/custom-fields.tsx";
import { useSync } from "../../sync/context.tsx";
import { useActor, useLive } from "../../sync/replica.ts";
import { SyncStateBadge } from "./shared.tsx";

/** Typed hours (`10`, `37.5`, `7,5`) → whole minutes 0–10 080; `""` → null (the default). */
export function parseWeeklyHours(text: string): number | null | "invalid" {
  const s = text.trim().replace(",", ".");
  if (s === "") return null;
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return "invalid";
  const hours = Number(s);
  if (hours > WEEKLY_CAPACITY_HOURS_MAX) return "invalid";
  return Math.round(hours * 60);
}

/** Minutes as the field shows them: `10`, `37.5`; `""` for none. */
export function weeklyHoursText(minutes: unknown): string {
  return isWeeklyCapacityMin(minutes) ? String(Math.round((minutes / 60) * 100) / 100) : "";
}

/** The person's sites (live memberships), for the matrix's manager rule. */
function usePersonSites(): (personId: string) => string[] {
  const memberships = useLive("membership");
  return useMemo(() => {
    const map = new Map<string, string[]>();
    for (const m of memberships) {
      const p = m.fields.person_id;
      const s = m.fields.site_id;
      if (typeof p !== "string" || typeof s !== "string") continue;
      map.set(p, [...(map.get(p) ?? []), s]);
    }
    return (id: string) => map.get(id) ?? [];
  }, [memberships]);
}

/** Whether this person may set someone's hours per week. */
export function useMaySetCapacity(): (person: EditableState) => boolean {
  const actor = useActor();
  const personSites = usePersonSites();
  return (person) =>
    actor !== null &&
    canWrite(
      actor,
      "person",
      "update",
      { id: person.entity_id, ...person.fields },
      { weekly_capacity_min: 0 },
      { personSites },
    ).ok;
}

export function PersonCapacity({
  person,
  pending,
  disabled,
}: {
  person: EditableState;
  pending: boolean;
  disabled: boolean;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const id = useId();
  const settings = useOrgSettings();
  const may = useMaySetCapacity()(person);
  const current = weeklyHoursText(person.fields.weekly_capacity_min);
  const [typed, setTyped] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const shown = typed ?? current;
  const changed = shown.trim() !== current;
  const orgHours = weeklyCapacityHoursOf(settings);
  const locked = disabled || !may;

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const minutes = parseWeeklyHours(shown);
    if (minutes === "invalid") {
      setError(t`Enter hours from 0 to ${WEEKLY_CAPACITY_HOURS_MAX}, or leave it empty.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "person",
        entity_id: person.entity_id,
        kind: "update",
        payload: { weekly_capacity_min: minutes },
      });
      setTyped(null);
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
      aria-label={t`Hours per week`}
      data-testid="person-capacity"
    >
      <Field
        label={t`Hours per week`}
        htmlFor={id}
        optional={t`optional`}
        hint={t`How many hours the calendar plans this person for. Empty: the organization's ${orgHours} h.`}
        error={error ?? undefined}
      >
        <Input
          id={id}
          className="ui-mono"
          inputMode="decimal"
          value={shown}
          placeholder={String(orgHours)}
          maxLength={6}
          disabled={locked || busy}
          invalid={error !== null}
          onChange={(e) => {
            setTyped(e.target.value);
            setError(null);
          }}
          data-testid="person-capacity-input"
        />
      </Field>
      {locked ? null : (
        <div className="settings__form-actions">
          <Button
            type="submit"
            variant="primary"
            disabled={busy || !changed}
            data-testid="person-capacity-save"
          >
            <Trans>Save hours</Trans>
          </Button>
          <SyncStateBadge pending={pending} />
        </div>
      )}
    </form>
  );
}
