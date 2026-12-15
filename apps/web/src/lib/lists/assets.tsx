// The asset list's filters, sorts and columns (contracts §56): status and category as before
// plus the location subtree, the search over name, code, serial, model and manufacturer; sort by
// code, name or status. Contracts §84.2: the Warranty filter (under warranty, ending within 30
// days — the digest's link —, ended, none). The trees stay the default view: any filter, search or sort switches the
// page to the flat list (as the search did, contracts §21).

import { useLingui } from "@lingui/react/macro";
import { ASSET_STATUSES, type AssetStatus } from "@lkup/schema";
import { ASSET_LIST_SPEC } from "@lkup/schema/report-data";
import type { FilterField, ListColumn, ListDef, SortChoice } from "../../components/list/types.ts";
import {
  type AssetRow,
  compareAssets,
  formatPath,
  type LocationRow,
  locationPath,
} from "../asset-tree.ts";
import { useAssetLabels } from "../assets.tsx";
import type { ListSort } from "../list-query.ts";
import type { TreeOption } from "./places.ts";
import { treeLabel } from "./work-orders.tsx";

// The filter function lives in @lkup/schema (contracts §91.3); it keeps its name here.
export { ASSET_LIST_SPEC, filterAssets } from "@lkup/schema/report-data";

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** The default order (code, then name — `compareAssets`) or the chosen one; ties by code. */
export function sortAssets(assets: readonly AssetRow[], sort: ListSort | null): AssetRow[] {
  const out = [...assets];
  if (!sort) return out.sort(compareAssets);
  const dir = sort.dir === "desc" ? -1 : 1;
  switch (sort.key) {
    case "name":
      return out.sort((a, b) => collator.compare(a.name, b.name) * dir || compareAssets(a, b));
    case "status": {
      const rank = (s: string) => ASSET_STATUSES.indexOf(s as AssetStatus);
      return out.sort((a, b) => (rank(a.status) - rank(b.status)) * dir || compareAssets(a, b));
    }
    default:
      // `code`: coded assets first in natural order, uncoded after them whatever the direction.
      return out.sort((a, b) => {
        if (a.code && b.code) return collator.compare(a.code, b.code) * dir || compareAssets(a, b);
        return compareAssets(a, b);
      });
  }
}

export interface AssetListInputs {
  locations: readonly TreeOption[];
  categories: readonly { id: string; name: string }[];
  locationById: ReadonlyMap<string, LocationRow>;
}

export function useAssetListDef(inputs: AssetListInputs): ListDef<AssetRow> {
  const { t } = useLingui();
  const labels = useAssetLabels();
  const { locations, categories, locationById } = inputs;
  const fields: FilterField[] = [
    {
      key: "status",
      label: t`Status`,
      kind: "multi",
      options: ASSET_STATUSES.map((s) => ({ value: s, label: labels.status[s] })),
    },
    {
      key: "category",
      label: t`Category`,
      kind: "select",
      anyLabel: t`Any category`,
      options: categories.map((c) => ({ value: c.id, label: c.name })),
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
  ];
  fields.push({
    key: "warranty",
    label: t`Warranty`,
    kind: "select",
    anyLabel: t`Any warranty`,
    options: [
      { value: "active", label: t`Under warranty` },
      { value: "ending", label: t`Ending within 30 days` },
      { value: "ended", label: t`Warranty ended` },
      { value: "none", label: t`No warranty recorded` },
    ],
  });
  const sorts: SortChoice[] = [
    { key: "code", label: t`Code`, defaultDir: "asc" },
    { key: "name", label: t`Name`, defaultDir: "asc" },
    { key: "status", label: t`Status`, defaultDir: "asc" },
  ];
  const columns: ListColumn<AssetRow>[] = [
    { key: "code", header: t`Code`, text: (a) => a.code ?? "" },
    { key: "name", header: t`Name`, text: (a) => a.name },
    {
      key: "status",
      header: t`Status`,
      text: (a) => labels.status[a.status as AssetStatus] ?? a.status,
    },
    {
      key: "location",
      header: t`Location`,
      text: (a) => formatPath(locationPath(a.location_id, locationById)),
    },
  ];
  return {
    list: "assets",
    spec: ASSET_LIST_SPEC,
    fields,
    sorts,
    defaultSort: t`Code, then name`,
    columns,
    builtIns: [],
  };
}
