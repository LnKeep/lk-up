// **Change…** of the PM list (contracts §79.3): Assignee, Team, Active / paused or the Interval of
// the picked schedules — each row's update is what the schedule's own form (or its Pause / Resume)
// writes (`planPmBulk`, `lib/bulk.ts`); meter schedules keep their meter interval and are skipped
// for Interval. `PmSelectionBar` is the list's sticky bar.

import { Trans, useLingui } from "@lingui/react/macro";
import { PM_INTERVAL_MAX, PM_INTERVAL_UNITS, type PmIntervalUnit } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Input, Select } from "@lkup/ui";
import { useId, useMemo, useState } from "react";
import { type BulkPmRow, type PmBulkChange, type PmBulkField, planPmBulk } from "../lib/bulk.ts";
import type { PmListRow } from "../lib/lists/pm.tsx";
import { lastDueOf } from "../lib/pm.ts";
import { usePmLabels } from "../lib/pm-labels.tsx";
import { type Selection, selectedShown } from "../lib/selection.ts";
import { teamFits, useTeams } from "../lib/teams.ts";
import { useActor, useStore } from "../sync/replica.ts";
import { BulkDialog } from "./BulkDialog.tsx";
import { SelectionBar } from "./list/Selection.tsx";
import { usePickLists } from "./PmForm.tsx";

export interface BulkPmPick extends BulkPmRow {
  label: string;
}

export function BulkPmChange({
  rows,
  onClose,
}: {
  rows: readonly BulkPmPick[];
  onClose: () => void;
}) {
  const { t } = useLingui();
  const actor = useActor();
  const teams = useTeams();
  const labels = usePmLabels();
  const lists = usePickLists(actor?.site_ids ?? []);
  const ids = { field: useId(), value: useId(), unit: useId() };
  const sites = useMemo(
    () => new Set(rows.map((r) => (typeof r.fields.site_id === "string" ? r.fields.site_id : ""))),
    [rows],
  );
  const people = useMemo(() => {
    const byId = new Map<string, string>();
    for (const site of sites) {
      for (const p of lists.members.get(site) ?? []) byId.set(p.id, p.label);
    }
    return [...byId]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [sites, lists.members]);
  const teamOptions = teams.live.filter((team) => team.site_id === null || sites.has(team.site_id));

  const [field, setField] = useState<PmBulkField>("assignee");
  const [person, setPerson] = useState("");
  const [team, setTeam] = useState("");
  const [active, setActive] = useState<"active" | "paused">("paused");
  const [count, setCount] = useState("1");
  const [unit, setUnit] = useState<PmIntervalUnit>("month");
  const n = /^\d+$/.test(count.trim()) ? Number(count.trim()) : Number.NaN;
  const countOk = Number.isInteger(n) && n >= 1 && n <= PM_INTERVAL_MAX;

  const change: PmBulkChange | null =
    field === "assignee"
      ? { field, person: person || null }
      : field === "team"
        ? { field, team: team || null }
        : field === "active"
          ? { field, active: active === "active" }
          : countOk
            ? { field, count: n, unit }
            : null;
  const plan = change
    ? planPmBulk(rows, change, actor, {
        isMember: (p, site) => (lists.members.get(site) ?? []).some((m) => m.id === p),
        teamFits: (id, site) => teamFits(teams, id, site),
      })
    : null;
  const names = new Map(rows.map((r) => [r.id, r.label]));
  const max = PM_INTERVAL_MAX;
  const total = rows.length;

  return (
    <BulkDialog
      title={t`Change ${total} schedules`}
      plan={plan}
      nameOf={(id) => names.get(id) ?? id}
      problem={field === "interval" && !countOk ? t`Enter a whole number from 1 to ${max}.` : null}
      onClose={onClose}
      testId="bulk-pm-dialog"
    >
      <Field label={t`Field`} htmlFor={ids.field}>
        <Select
          id={ids.field}
          value={field}
          onChange={(e) => setField(e.target.value as PmBulkField)}
          data-testid="bulk-field"
        >
          <option value="assignee">{t`Assignee`}</option>
          <option value="team">{t`Team`}</option>
          <option value="active">{t`Active / paused`}</option>
          <option value="interval">{t`Interval`}</option>
        </Select>
      </Field>
      {field === "assignee" ? (
        <Field label={t`Assignee`} htmlFor={ids.value}>
          <Select
            id={ids.value}
            value={person}
            onChange={(e) => setPerson(e.target.value)}
            data-testid="bulk-value"
          >
            <option value="">{t`Unassigned`}</option>
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        </Field>
      ) : field === "team" ? (
        <Field label={t`Team`} htmlFor={ids.value}>
          <Select
            id={ids.value}
            value={team}
            onChange={(e) => setTeam(e.target.value)}
            data-testid="bulk-value"
          >
            <option value="">{t`No team`}</option>
            {teamOptions.map((tm) => (
              <option key={tm.id} value={tm.id}>
                {tm.name}
              </option>
            ))}
          </Select>
        </Field>
      ) : field === "active" ? (
        <Field label={t`Status`} htmlFor={ids.value}>
          <Select
            id={ids.value}
            value={active}
            onChange={(e) => setActive(e.target.value as "active" | "paused")}
            data-testid="bulk-value"
          >
            <option value="paused">{t`Paused`}</option>
            <option value="active">{t`Active`}</option>
          </Select>
        </Field>
      ) : (
        <div className="pm-form__every">
          <Field label={t`Every`} htmlFor={ids.value}>
            <Input
              id={ids.value}
              type="number"
              inputMode="numeric"
              min={1}
              max={PM_INTERVAL_MAX}
              value={count}
              onChange={(e) => setCount(e.target.value)}
              data-testid="bulk-value"
            />
          </Field>
          <Field label={t`Unit`} htmlFor={ids.unit}>
            <Select
              id={ids.unit}
              value={unit}
              onChange={(e) => setUnit(e.target.value as PmIntervalUnit)}
              data-testid="bulk-unit"
            >
              {PM_INTERVAL_UNITS.map((u) => (
                <option key={u} value={u}>
                  {labels.unit[u]}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      )}
      <p className="ui-muted">
        <Trans>
          Each schedule gets the same change its own form makes; the server checks each one.
        </Trans>
      </p>
    </BulkDialog>
  );
}

/** The PM list's selection bar: the count, «Select all N shown», Change… and Clear. */
export function PmSelectionBar({
  selection,
  shown,
  states,
}: {
  selection: Selection;
  shown: readonly PmListRow[];
  states: ReadonlyMap<string, EditableState>;
}) {
  const store = useStore();
  const [open, setOpen] = useState(false);
  const picked = selectedShown(selection.ids, shown, (r) => r.id);
  const rows: BulkPmPick[] = picked.flatMap((r) => {
    const state = states.get(r.id);
    if (!state) return [];
    return [
      {
        id: r.id,
        fields: state.fields,
        zone: r.zone,
        lastDue: lastDueOf(store?.lookup ?? null, state.fields),
        label: r.title,
      },
    ];
  });
  return (
    <>
      <SelectionBar
        selection={selection}
        selected={picked.length}
        shownIds={shown.map((r) => r.id)}
      >
        <Button
          size="sm"
          variant="primary"
          disabled={picked.length === 0}
          onClick={() => setOpen(true)}
          data-testid="bulk-change"
        >
          <Trans>Change…</Trans>
        </Button>
      </SelectionBar>
      {open && rows.length > 0 ? <BulkPmChange rows={rows} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
