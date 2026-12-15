// The work-order list's filters, sorts, columns and built-in views (contracts §56). Pure rows
// and functions — status (several), priority, type, assignee (me, unassigned, a person), asset
// with its children, location subtree, category, due bucket, created in a period, from a PM
// schedule, team (contracts §69.4: mine, none, a team), template (contracts §77.4: none, a
// template), approval (contracts §78.4: waiting for a manager), links (contracts §97.3: has
// children, is a duplicate), fix (contracts §169.5: a quick fix), search over number, title and
// asset; the hold reason's words as a column (contracts §78.5: a configurable reason's label) — and
// one hook that words them for the bar.
// The default order is the status-group order of contracts §19 (`compareWorkOrders`).

import { useLingui } from "@lingui/react/macro";
import { PRIORITIES, WO_STATUSES, WO_TYPES, type WoStatus } from "@lkup/schema";
import { PRIORITY_VALUE, WO_LIST_SPEC, type WoListRow } from "@lkup/schema/report-data";
import type {
  BuiltInView,
  FilterField,
  FilterOption,
  ListColumn,
  ListDef,
  SortChoice,
} from "../../components/list/types.ts";
import type { ListSort } from "../list-query.ts";
import { dateInZone } from "../wo-form.ts";
import { useWoLabels } from "../work-orders.tsx";
import { PERIOD_PRESETS } from "./dates.ts";
import type { TreeOption } from "./places.ts";

export type { WoFilterContext, WoListRow, WoRowLookups } from "@lkup/schema/report-data";
// The rows and the filter function live in @lkup/schema (contracts §91.3: a scheduled report on
// the server filters with the same code); they keep their names here.
export {
  filterWorkOrders,
  naturalKey,
  PRIORITY_VALUE,
  searchWords,
  WO_APPROVAL_VALUES,
  WO_DUE_BUCKETS,
  WO_LINK_VALUES,
  WO_LIST_SPEC,
  woListRow,
} from "@lkup/schema/report-data";

const STATUS_GROUP: Record<WoStatus, number> = {
  open: 0,
  in_progress: 0,
  on_hold: 0,
  done: 1,
  closed: 2,
};

/** The default order (contracts §19): open work, then done, then closed; by priority; newest. */
export function compareWoRows(a: WoListRow, b: WoListRow): number {
  return (
    STATUS_GROUP[a.status] - STATUS_GROUP[b.status] ||
    PRIORITY_VALUE[b.priority] - PRIORITY_VALUE[a.priority] ||
    b.created - a.created ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** Nulls last whatever the direction; ties fall back to the default order. */
function byNullable(
  pick: (r: WoListRow) => number | string | null,
  dir: 1 | -1,
): (a: WoListRow, b: WoListRow) => number {
  return (a, b) => {
    const x = pick(a);
    const y = pick(b);
    if (x === null || y === null) {
      if (x === y) return compareWoRows(a, b);
      return x === null ? 1 : -1;
    }
    const c = x < y ? -1 : x > y ? 1 : 0;
    return c * dir || compareWoRows(a, b);
  };
}

/** A new array in the sort's order (null: the default order). */
export function sortWorkOrders(rows: readonly WoListRow[], sort: ListSort | null): WoListRow[] {
  const out = [...rows];
  if (!sort) return out.sort(compareWoRows);
  const dir = sort.dir === "desc" ? -1 : 1;
  switch (sort.key) {
    case "due":
      return out.sort(byNullable((r) => r.due, dir));
    case "priority":
      return out.sort(byNullable((r) => PRIORITY_VALUE[r.priority], dir));
    case "created":
      return out.sort(byNullable((r) => r.created, dir));
    case "updated":
      return out.sort(byNullable((r) => r.updated, dir));
    case "number":
      return out.sort(byNullable((r) => (r.number ? r.numberKey : null), dir));
    default:
      return out.sort(compareWoRows);
  }
}

export interface WoListInputs {
  personId: string | null;
  people: ReadonlyMap<string, string>;
  assets: readonly TreeOption[];
  locations: readonly TreeOption[];
  categories: readonly { id: string; name: string }[];
  /** Contracts §69.4: the live teams of the replica, by name. */
  teams?: readonly { id: string; name: string }[];
  /** Contracts §77.4: the templates of the replica (deleted ones too: old work orders name them). */
  templates?: readonly { id: string; name: string; deleted?: boolean }[];
  schedules: readonly { id: string; title: string }[];
  manager: boolean;
  zoneOf(siteId: string): string;
}

/** People for an assignee filter: Me and Unassigned first, then everyone else by name. */
export function peopleOptions(
  people: ReadonlyMap<string, string>,
  personId: string | null,
  me: string,
  unassigned: string | null,
): FilterOption[] {
  const others = [...people.entries()]
    .filter(([id]) => id !== personId)
    .sort((a, b) => a[1].localeCompare(b[1]))
    .map(([value, label]) => ({ value, label }));
  const head: FilterOption[] = [{ value: "me", label: me }];
  if (unassigned) head.push({ value: "unassigned", label: unassigned });
  return [...head, ...others];
}

/** The indentation of a tree option in a select (no CSS reaches an `<option>`). */
export function treeLabel(o: TreeOption): FilterOption {
  return { value: o.value, label: o.label, depth: o.depth, group: o.group };
}

/** Periods for a "created" filter, worded. */
export function usePeriodOptions(): FilterOption[] {
  const { t } = useLingui();
  const words: Record<(typeof PERIOD_PRESETS)[number], string> = {
    "7d": t`Last 7 days`,
    "30d": t`Last 30 days`,
    "90d": t`Last 90 days`,
    "365d": t`Last 12 months`,
  };
  return PERIOD_PRESETS.map((value) => ({ value, label: words[value] }));
}

/** The work-order list worded for the bar: fields, sorts, CSV / print columns, built-in views. */
export function useWorkOrderListDef(inputs: WoListInputs): ListDef<WoListRow> {
  const { t } = useLingui();
  const labels = useWoLabels();
  const periods = usePeriodOptions();
  const { personId, people, assets, locations, categories, schedules, manager, zoneOf } = inputs;
  const teams = inputs.teams ?? [];
  const templates = inputs.templates ?? [];
  const fields: FilterField[] = [
    {
      key: "status",
      label: t`Status`,
      kind: "multi",
      options: WO_STATUSES.map((s) => ({ value: s, label: labels.status[s] })),
    },
    {
      key: "priority",
      label: t`Priority`,
      kind: "multi",
      options: [...PRIORITIES].reverse().map((p) => ({ value: p, label: labels.priority[p] })),
    },
    {
      key: "type",
      label: t`Type`,
      kind: "multi",
      options: WO_TYPES.map((v) => ({ value: v, label: labels.type[v] })),
    },
    {
      key: "assignee",
      label: t`Assignee`,
      kind: "select",
      anyLabel: t`Anyone`,
      options: peopleOptions(people, personId, t`Me`, t`Unassigned`),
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
      key: "location",
      label: t`Location`,
      kind: "select",
      anyLabel: t`Any location`,
      options: locations.map(treeLabel),
      chip: (v) => {
        const label = locations.find((l) => l.value === v)?.label ?? t`Unknown location`;
        return t`${label} and below`;
      },
    },
    {
      key: "category",
      label: t`Category`,
      kind: "select",
      anyLabel: t`Any category`,
      options: categories.map((c) => ({ value: c.id, label: c.name })),
    },
    {
      key: "team",
      label: t`Team`,
      kind: "select",
      anyLabel: t`Any team`,
      options: [
        { value: "mine", label: t`My teams` },
        { value: "none", label: t`No team` },
        ...teams.map((team) => ({ value: team.id, label: team.name })),
      ],
    },
    {
      key: "template",
      label: t`Template`,
      kind: "select",
      anyLabel: t`Any template`,
      options: [
        { value: "none", label: t`No template` },
        ...templates.map((tpl) => {
          const name = tpl.name;
          return { value: tpl.id, label: tpl.deleted ? t`${name} (removed)` : name };
        }),
      ],
    },
    {
      key: "approval",
      label: t`Approval`,
      kind: "select",
      anyLabel: t`Any approval`,
      options: [{ value: "waiting", label: t`Waiting for approval` }],
    },
    {
      key: "links",
      label: t`Links`,
      kind: "select",
      anyLabel: t`Any links`,
      options: [
        { value: "has_children", label: t`Has children` },
        { value: "duplicate", label: t`Is a duplicate` },
      ],
    },
    {
      key: "fix",
      label: t`Fix`,
      kind: "select",
      anyLabel: t`Any fix`,
      options: [{ value: "quick", label: t`Quick fix` }],
    },
    {
      key: "due",
      label: t`Due`,
      kind: "select",
      anyLabel: t`Any due date`,
      options: [
        { value: "overdue", label: t`Overdue` },
        { value: "today", label: t`Due today` },
        { value: "week", label: t`Due this week` },
        { value: "none", label: t`No due date` },
      ],
    },
    { key: "created", label: t`Created`, kind: "period", anyLabel: t`Any time`, options: periods },
    {
      key: "pm",
      label: t`PM schedule`,
      kind: "select",
      anyLabel: t`With or without`,
      options: [
        { value: "any", label: t`From any PM schedule` },
        { value: "none", label: t`Not from a PM schedule` },
        ...schedules.map((s) => ({ value: s.id, label: s.title })),
      ],
    },
  ];
  const sorts: SortChoice[] = [
    { key: "due", label: t`Due date`, defaultDir: "asc" },
    { key: "priority", label: t`Priority`, defaultDir: "desc" },
    { key: "created", label: t`Created`, defaultDir: "desc" },
    { key: "updated", label: t`Updated`, defaultDir: "desc" },
    { key: "number", label: t`Number`, defaultDir: "asc" },
  ];
  const date = (ms: number | null, siteId: string) =>
    ms === null ? "" : dateInZone(ms, zoneOf(siteId));
  const columns: ListColumn<WoListRow>[] = [
    { key: "number", header: t`Number`, text: (r) => r.number ?? "" },
    { key: "title", header: t`Title`, text: (r) => r.title },
    { key: "status", header: t`Status`, text: (r) => labels.status[r.status] },
    { key: "priority", header: t`Priority`, text: (r) => labels.priority[r.priority] },
    { key: "type", header: t`Type`, text: (r) => labels.type[r.type] },
    { key: "asset", header: t`Asset`, text: (r) => r.assetLabel },
    { key: "assignee", header: t`Assignee`, text: (r) => r.assigneeName },
    { key: "team", header: t`Team`, text: (r) => r.teamName },
    { key: "due", header: t`Due`, text: (r) => date(r.due, r.siteId) },
    { key: "created", header: t`Created`, text: (r) => date(r.created, r.siteId) },
    // Contracts §78.5: the hold's words — a configurable reason's label, else the built-in one
    // (last, so the columns before it stay where printed lists and exports had them).
    { key: "hold", header: t`Hold reason`, text: (r) => r.holdLabel ?? "" },
  ];
  const open = "status=open,in_progress,on_hold";
  const builtIns: BuiltInView[] = [
    { id: "mine-open", name: t`My open work orders`, query: `${open}&assignee=me` },
    { id: "overdue", name: t`Overdue`, query: "due=overdue&sort=due" },
  ];
  if (manager) {
    builtIns.push({ id: "unassigned", name: t`Unassigned`, query: `${open}&assignee=unassigned` });
  }
  return {
    list: "work_orders",
    spec: WO_LIST_SPEC,
    fields,
    sorts,
    defaultSort: t`Status, then priority`,
    columns,
    builtIns,
  };
}
