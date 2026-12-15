// The purchase order list's filters, sorts and columns (contracts §103.9, the bar of §56/§70): the
// search over the number, the vendor and the note; the site, the status (several), the vendor,
// «Drafted by the server» and «Waiting for approval»; sorts by number (newest first, the default),
// total and expected date. The CSV / PDF / Excel / Print take the columns below.

import { useLingui } from "@lingui/react/macro";
import { moneyText, PO_STATUSES, type PoStatus } from "@lkup/schema";
import type { FilterField, ListColumn, ListDef, SortChoice } from "../../components/list/types.ts";
import type { ListQuery, ListSort, QuerySpec } from "../list-query.ts";
import { comparePoNewest, type PoView } from "../purchasing.ts";

export const PO_LIST_SPEC: QuerySpec = {
  filters: [
    { key: "site", single: true },
    { key: "status", values: PO_STATUSES },
    { key: "vendor", single: true },
    { key: "auto", values: ["yes"], single: true },
    { key: "waiting", values: ["yes"], single: true },
  ],
  sorts: ["number", "total", "expected"],
  search: true,
};

/** A PO as the list shows it: the view with its vendor's and site's names. */
export interface PoListRow extends PoView {
  vendor: string;
  site: string;
}

export function filterPurchaseOrders(rows: readonly PoListRow[], query: ListQuery): PoListRow[] {
  const site = query.filters.site?.[0] ?? null;
  const statuses = new Set(query.filters.status ?? []);
  const vendor = query.filters.vendor?.[0] ?? null;
  const auto = query.filters.auto?.[0] === "yes";
  const waiting = query.filters.waiting?.[0] === "yes";
  const needle = query.q.trim().toLowerCase();
  return rows.filter((r) => {
    if (site !== null && r.site_id !== site) return false;
    if (statuses.size > 0 && !statuses.has(r.status)) return false;
    if (vendor !== null && r.vendor_id !== vendor) return false;
    if (auto && !r.auto) return false;
    if (waiting && !r.waiting) return false;
    if (needle !== "") {
      const hay = [r.number, r.vendor, r.note].filter(Boolean).join(" ").toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

/** Newest first unless a sort is chosen. */
export function sortPurchaseOrders(rows: readonly PoListRow[], sort: ListSort | null): PoListRow[] {
  const out = [...rows];
  if (!sort) return out.sort(comparePoNewest);
  const dir = sort.dir === "desc" ? -1 : 1;
  if (sort.key === "total")
    return out.sort((a, b) => (a.totals.total - b.totals.total) * dir || comparePoNewest(a, b));
  if (sort.key === "expected") {
    return out.sort((a, b) => {
      const x = a.expected_on ?? "9999-12-31";
      const y = b.expected_on ?? "9999-12-31";
      return (x < y ? -1 : x > y ? 1 : 0) * dir || comparePoNewest(a, b);
    });
  }
  return out.sort((a, b) => -comparePoNewest(a, b) * dir);
}

/** The words of each status. */
export function usePoStatusLabels(): Record<PoStatus, string> {
  const { t } = useLingui();
  return {
    draft: t({ message: "Draft", context: "purchase order" }),
    submitted: t({ message: "Waiting for approval", context: "purchase order" }),
    approved: t({ message: "Approved", context: "purchase order" }),
    sent: t({ message: "Sent", context: "purchase order" }),
    partly_received: t({ message: "Partly received", context: "purchase order" }),
    received: t({ message: "Received", context: "purchase order" }),
    cancelled: t({ message: "Cancelled", context: "purchase order" }),
  };
}

export interface PoListInputs {
  sites: ReadonlyArray<readonly [string, string]>;
  vendors: ReadonlyArray<readonly [string, string]>;
  /** A cost in the site's currency for the printed cells. */
  money: (value: number) => string;
}

export function usePoListDef(inputs: PoListInputs): ListDef<PoListRow> {
  const { t } = useLingui();
  const labels = usePoStatusLabels();
  const fields: FilterField[] = [
    {
      key: "status",
      label: t`Status`,
      kind: "multi",
      options: PO_STATUSES.map((s) => ({ value: s, label: labels[s] })),
    },
    {
      key: "site",
      label: t`Site`,
      kind: "select",
      anyLabel: t`Every site`,
      options: inputs.sites.map(([value, label]) => ({ value, label })),
    },
    {
      key: "vendor",
      label: t`Vendor`,
      kind: "select",
      anyLabel: t`Any vendor`,
      options: inputs.vendors.map(([value, label]) => ({ value, label })),
    },
    {
      key: "auto",
      label: t`Drafted by the server`,
      kind: "select",
      anyLabel: t`Anyone's`,
      options: [{ value: "yes", label: t`Drafted by the server` }],
    },
    {
      key: "waiting",
      label: t`Approval`,
      kind: "select",
      anyLabel: t`Any approval`,
      options: [{ value: "yes", label: t`Waiting for approval` }],
    },
  ];
  const sorts: SortChoice[] = [
    { key: "number", label: t`Number`, defaultDir: "desc" },
    { key: "total", label: t`Total`, defaultDir: "desc" },
    { key: "expected", label: t`Expected`, defaultDir: "asc" },
  ];
  const columns: ListColumn<PoListRow>[] = [
    { key: "number", header: t`Number`, text: (r) => r.number ?? t`Number pending` },
    { key: "vendor", header: t`Vendor`, text: (r) => r.vendor },
    { key: "site", header: t`Site`, text: (r) => r.site },
    { key: "status", header: t`Status`, text: (r) => labels[r.status] },
    { key: "lines", header: t`Lines`, text: (r) => String(r.lines.length), numeric: true },
    {
      key: "total",
      header: t`Total`,
      text: (r) => inputs.money(r.totals.total),
      csv: (r) => moneyText(r.totals.total),
      numeric: true,
      format: "money",
    },
    {
      key: "received",
      header: t`Received`,
      text: (r) => inputs.money(r.receivedValue),
      csv: (r) => moneyText(r.receivedValue),
      numeric: true,
      format: "money",
    },
    { key: "expected", header: t`Expected`, text: (r) => r.expected_on ?? "" },
    {
      key: "auto",
      header: t`Drafted by the server`,
      text: (r) => (r.auto ? t`Yes` : ""),
      csv: (r) => (r.auto ? "yes" : ""),
    },
  ];
  return {
    list: "purchase_orders",
    spec: PO_LIST_SPEC,
    fields,
    sorts,
    defaultSort: t`Newest first`,
    columns,
    builtIns: [],
  };
}
