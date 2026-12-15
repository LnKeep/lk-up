// The PM schedule list's filters, sorts and columns (contracts §56): active or paused, asset with
// its children, assignee (me, unassigned, a person), the next due date (overdue, the next 7 or
// 30 days) and the mode; sort by due or title; the default order is active first, the soonest
// due first, then by title (contracts §24).

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { csvNumber, PM_SCHEDULE_MODES, type PmIntervalUnit } from "@lkup/schema";
import { PM_LIST_SPEC, type PmListRow } from "@lkup/schema/report-data";
import type { FilterField, ListColumn, ListDef, SortChoice } from "../../components/list/types.ts";
import type { ListSort } from "../list-query.ts";
import { usePmLabels } from "../pm-labels.tsx";
import { formatAmount } from "../pm-meter.ts";
import { dateInZone } from "../wo-form.ts";
import type { TreeOption } from "./places.ts";
import { peopleOptions, treeLabel } from "./work-orders.tsx";

export type { PmFilterContext, PmListRow } from "@lkup/schema/report-data";
// The rows and the filter function live in @lkup/schema (contracts §91.3); they keep their names here.
export { filterSchedules, PM_DUE_BUCKETS, PM_LIST_SPEC } from "@lkup/schema/report-data";

/** Active first, the soonest due first (no date last), then by title. */
export function comparePmRows(a: PmListRow, b: PmListRow): number {
  return (
    Number(b.active) - Number(a.active) ||
    (a.due ?? Number.MAX_SAFE_INTEGER) - (b.due ?? Number.MAX_SAFE_INTEGER) ||
    a.title.localeCompare(b.title)
  );
}

export function sortSchedules(rows: readonly PmListRow[], sort: ListSort | null): PmListRow[] {
  const out = [...rows];
  if (!sort) return out.sort(comparePmRows);
  const dir = sort.dir === "desc" ? -1 : 1;
  if (sort.key === "title") {
    return out.sort((a, b) => a.title.localeCompare(b.title) * dir || comparePmRows(a, b));
  }
  return out.sort((a, b) => {
    if (a.due === null || b.due === null) {
      if (a.due === b.due) return a.title.localeCompare(b.title);
      return a.due === null ? 1 : -1;
    }
    return (a.due - b.due) * dir || a.title.localeCompare(b.title);
  });
}

export interface PmListInputs {
  personId: string | null;
  people: ReadonlyMap<string, string>;
  assets: readonly TreeOption[];
}

/** "Every week", "Every 3 months" as text (the CSV and the print view). */
export function useEveryText(): (count: number, unit: PmIntervalUnit) => string {
  const { t } = useLingui();
  return (count, unit) => {
    switch (unit) {
      case "day":
        return t`${plural(count, { one: "Every day", other: "Every # days" })}`;
      case "week":
        return t`${plural(count, { one: "Every week", other: "Every # weeks" })}`;
      case "month":
        return t`${plural(count, { one: "Every month", other: "Every # months" })}`;
      case "year":
        return t`${plural(count, { one: "Every year", other: "Every # years" })}`;
    }
  };
}

export function usePmListDef(inputs: PmListInputs): ListDef<PmListRow> {
  const { t } = useLingui();
  const labels = usePmLabels();
  const every = useEveryText();
  const { personId, people, assets } = inputs;
  const fields: FilterField[] = [
    {
      key: "active",
      label: t`Status`,
      kind: "select",
      anyLabel: t`Active or paused`,
      options: [
        { value: "active", label: t`Active` },
        { value: "paused", label: t`Paused` },
      ],
    },
    {
      key: "asset",
      label: t`Asset`,
      kind: "select",
      anyLabel: t`Any asset`,
      options: assets.map(treeLabel),
      chip: (v) => {
        const label = assets.find((a) => a.value === v)?.label ?? t`Unknown asset`;
        return t`${label} and its parts`;
      },
    },
    {
      key: "assignee",
      label: t`Assignee`,
      kind: "select",
      anyLabel: t`Anyone`,
      options: peopleOptions(people, personId, t`Me`, t`Unassigned`),
    },
    {
      key: "due",
      label: t`Next due`,
      kind: "select",
      anyLabel: t`Any due date`,
      options: [
        { value: "overdue", label: t`Overdue` },
        { value: "next7", label: t`Next 7 days` },
        { value: "next30", label: t`Next 30 days` },
      ],
    },
    {
      key: "mode",
      label: t`Mode`,
      kind: "multi",
      options: PM_SCHEDULE_MODES.map((m) => ({
        value: m,
        label: m === "meter" ? t`Meter` : labels.mode[m],
      })),
    },
  ];
  const sorts: SortChoice[] = [
    { key: "due", label: t`Next due`, defaultDir: "asc" },
    { key: "title", label: t`Title`, defaultDir: "asc" },
  ];
  /**
   * Contracts §58.6: "Every 250 h" and "12500 h", as the list's cells show a meter schedule (the
   * print view); the CSV's Next due is the number alone (§59.3).
   */
  const inUnit = (value: number, unit: string | undefined) =>
    `${formatAmount(value)} ${unit ?? ""}`.trim();
  const meterEvery = (r: PmListRow): string => {
    const interval = r.meter?.meter_interval;
    if (typeof interval !== "number") return t`Meter`;
    const amount = inUnit(interval, r.meterUnit);
    return `${t`Every ${amount}`} · ${t`Meter`}`;
  };
  const columns: ListColumn<PmListRow>[] = [
    { key: "title", header: t`Title`, text: (r) => r.title },
    { key: "asset", header: t`Asset`, text: (r) => r.asset ?? "" },
    {
      key: "every",
      header: t`Repeats`,
      text: (r) =>
        r.mode === "meter" ? meterEvery(r) : `${every(r.count, r.unit)} · ${labels.mode[r.mode]}`,
    },
    {
      key: "due",
      header: t`Next due`,
      text: (r) =>
        r.mode === "meter"
          ? typeof r.meterDue === "number"
            ? inUnit(r.meterDue, r.meterUnit)
            : ""
          : r.due === null
            ? ""
            : dateInZone(r.due, r.zone),
      // Contracts §59.3: a meter's next due is just a number in the CSV (the unit stays in Repeats).
      csv: (r) =>
        r.mode === "meter"
          ? csvNumber(r.meterDue)
          : r.due === null
            ? ""
            : dateInZone(r.due, r.zone),
    },
    { key: "assignee", header: t`Assignee`, text: (r) => r.assignee ?? "" },
    { key: "active", header: t`Status`, text: (r) => (r.active ? t`Active` : t`Paused`) },
  ];
  const builtIns = [{ id: "overdue", name: t`Overdue`, query: "active=active&due=overdue" }];
  return {
    list: "pm",
    spec: PM_LIST_SPEC,
    fields,
    sorts,
    defaultSort: t`Active, then next due`,
    columns,
    builtIns,
  };
}
