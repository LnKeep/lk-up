// The request list's filters, sorts and columns (contracts §56): status, priority, asset with its
// children, location subtree (the request's place or its machine's), reporter, created in a
// period; sort by created or priority; the default order is the most urgent first, then the
// newest (`compareRequests`, contracts §22). The manager's triage tabs are the status filter.

import { useLingui } from "@lingui/react/macro";
import { PRIORITIES, REQUEST_STATUSES } from "@lkup/schema";
import { REQUEST_LIST_SPEC, type RequestListRow } from "@lkup/schema/report-data";
import type { FilterField, ListColumn, ListDef, SortChoice } from "../../components/list/types.ts";
import type { ListSort } from "../list-query.ts";
import { useRequestStatusLabels } from "../requests.tsx";
import { dateInZone } from "../wo-form.ts";
import { useWoLabels } from "../work-orders.tsx";
import type { TreeOption } from "./places.ts";
import { PRIORITY_VALUE, peopleOptions, treeLabel, usePeriodOptions } from "./work-orders.tsx";

export type {
  RequestFilterContext,
  RequestListRow,
  RequestRowLookups,
} from "@lkup/schema/report-data";
// The rows and the filter function live in @lkup/schema (contracts §91.3); they keep their names here.
export { filterRequests, REQUEST_LIST_SPEC, requestListRow } from "@lkup/schema/report-data";

/** The default order: the most urgent first (critical → low), then the newest. */
export function compareRequestRows(a: RequestListRow, b: RequestListRow): number {
  return (
    PRIORITY_VALUE[b.priority] - PRIORITY_VALUE[a.priority] ||
    b.created - a.created ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

export function sortRequests(
  rows: readonly RequestListRow[],
  sort: ListSort | null,
): RequestListRow[] {
  const out = [...rows];
  if (!sort) return out.sort(compareRequestRows);
  const dir = sort.dir === "desc" ? -1 : 1;
  if (sort.key === "created") {
    return out.sort((a, b) => (a.created - b.created) * dir || compareRequestRows(a, b));
  }
  if (sort.key === "priority") {
    return out.sort(
      (a, b) =>
        (PRIORITY_VALUE[a.priority] - PRIORITY_VALUE[b.priority]) * dir || b.created - a.created,
    );
  }
  return out.sort(compareRequestRows);
}

export interface RequestListInputs {
  personId: string | null;
  people: ReadonlyMap<string, string>;
  assets: readonly TreeOption[];
  locations: readonly TreeOption[];
  /** Managers: the tabs are the status. Operators: they only see their own reports. */
  triage: boolean;
  operator: boolean;
  zoneOf(siteId: string): string;
}

export function useRequestListDef(inputs: RequestListInputs): ListDef<RequestListRow> {
  const { t } = useLingui();
  const statusLabels = useRequestStatusLabels();
  const woLabels = useWoLabels();
  const periods = usePeriodOptions();
  const { personId, people, assets, locations, triage, operator, zoneOf } = inputs;
  const fields: FilterField[] = [];
  if (!triage) {
    fields.push({
      key: "status",
      label: t`Status`,
      kind: "multi",
      options: REQUEST_STATUSES.map((s) => ({ value: s, label: statusLabels[s] })),
    });
  }
  fields.push(
    {
      key: "priority",
      label: t`Priority`,
      kind: "multi",
      options: [...PRIORITIES].reverse().map((p) => ({ value: p, label: woLabels.priority[p] })),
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
  );
  if (!operator) {
    const reporters = peopleOptions(people, personId, t`Me`, null);
    fields.push({
      key: "reporter",
      label: t`Reporter`,
      kind: "select",
      anyLabel: t`Anyone`,
      options: [...reporters, { value: "anonymous", label: t`Anonymous` }],
    });
  }
  fields.push({
    key: "created",
    label: t`Reported`,
    kind: "period",
    anyLabel: t`Any time`,
    options: periods,
  });
  const sorts: SortChoice[] = [
    { key: "created", label: t`Reported`, defaultDir: "desc" },
    { key: "priority", label: t`Priority`, defaultDir: "desc" },
  ];
  const columns: ListColumn<RequestListRow>[] = [
    { key: "number", header: t`Number`, text: (r) => r.number ?? "" },
    { key: "title", header: t`Title`, text: (r) => r.title },
    { key: "status", header: t`Status`, text: (r) => statusLabels[r.status] },
    { key: "asset", header: t`Asset`, text: (r) => r.where },
    { key: "reporter", header: t`Reporter`, text: (r) => r.reporterName },
    {
      key: "created",
      header: t`Reported`,
      text: (r) => (r.created ? dateInZone(r.created, zoneOf(r.siteId)) : ""),
    },
    { key: "priority", header: t`Priority`, text: (r) => woLabels.priority[r.priority] },
  ];
  return {
    list: "requests",
    spec: REQUEST_LIST_SPEC,
    fields,
    sorts,
    defaultSort: t`Priority, then newest`,
    columns,
    builtIns: [],
  };
}
