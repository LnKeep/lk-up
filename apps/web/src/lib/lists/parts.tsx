// The parts list's filters, sorts and columns (contracts §56): as before — the search over code,
// name, manufacturer part number and bin, All | Below minimum (`stock=below`) and the category —
// now in the URL; sort by code, name or the stock on hand. Contracts §72: Stock also Over maximum
// (`stock=over`) and Not moved for 90 / 180 / 365 days (`stock=stale-180`, on the site's
// calendar), the Maximum, Reorder and Last movement columns (the CSV and the print view too).
// Contracts §76.5: the Site filter — a site shows its own parts and the org-wide ones with that
// site's stock (the page hands in a site-aware `stockOf`), «All sites (shared)» only the org-wide
// ones; no site = every part, an org-wide one with the person's sites summed.

import { useLingui } from "@lingui/react/macro";
import {
  csvNumber,
  isOverMax,
  isStale,
  reorderQty,
  STALE_DAYS_CHOICES,
  unitPriceText,
} from "@lkup/schema";
import type { FilterField, ListColumn, ListDef, SortChoice } from "../../components/list/types.ts";
import type { ListQuery, ListSort, QuerySpec } from "../list-query.ts";
import { formatQty, formatUnitPrice, type PartRow, searchParts } from "../parts.tsx";

/** `stale-<days>`: the «Not moved for N days» value of the Stock filter (contracts §72.2). */
export function staleValue(days: number): string {
  return `stale-${days}`;
}

/** The days of a `stale-<days>` value, or null for any other. */
export function staleDaysOf(value: string | undefined): number | null {
  const m = /^stale-(\d+)$/.exec(value ?? "");
  const days = m ? Number(m[1]) : Number.NaN;
  return (STALE_DAYS_CHOICES as readonly number[]).includes(days) ? days : null;
}

/** The Site filter's value for the org-wide parts (contracts §76.5). */
export const SHARED_PARTS = "shared";

export const PART_LIST_SPEC: QuerySpec = {
  filters: [
    { key: "site", single: true },
    {
      key: "stock",
      values: ["below", "over", ...[...STALE_DAYS_CHOICES].sort((a, b) => a - b).map(staleValue)],
      single: true,
    },
    { key: "category" },
  ],
  sorts: ["code", "name", "stock"],
  search: true,
};

/** What the Stock filter reads besides the rows (contracts §56, §72). */
export interface PartFilterInputs {
  /** The parts below their minimum. */
  below: ReadonlySet<string>;
  stockOf: (id: string) => number;
  /** The time of the part's latest movement, or null when it never moved. */
  lastMovementOf: (id: string) => number | null;
  /**
   * The first instant that still counts as moved, for N days on the part's site's calendar (an
   * org-wide part: the chosen site's, else the first site's).
   */
  staleCutoff: (siteId: string | null, days: number) => number;
}

/** The site the list's stock is read at: the Site filter's site, or null (every site summed). */
export function stockSiteOf(query: ListQuery): string | null {
  const site = query.filters.site?.[0] ?? null;
  return site === SHARED_PARTS ? null : site;
}

/** Parts the query lets through, in the catalog order (`searchParts`). */
export function filterParts(
  parts: readonly PartRow[],
  query: ListQuery,
  inputs: PartFilterInputs,
): PartRow[] {
  let list = searchParts(parts, query.q);
  const site = query.filters.site?.[0] ?? null;
  if (site === SHARED_PARTS) list = list.filter((p) => p.site_id === null);
  else if (site !== null) list = list.filter((p) => p.site_id === site || p.site_id === null);
  const stock = query.filters.stock?.[0];
  const staleDays = staleDaysOf(stock);
  if (stock === "below") list = list.filter((p) => inputs.below.has(p.id));
  else if (stock === "over") list = list.filter((p) => isOverMax(inputs.stockOf(p.id), p.max_qty));
  else if (staleDays !== null) {
    list = list.filter((p) =>
      isStale(
        inputs.stockOf(p.id),
        inputs.lastMovementOf(p.id),
        inputs.staleCutoff(p.site_id ?? stockSiteOf(query), staleDays),
      ),
    );
  }
  const categories = query.filters.category;
  if (categories) {
    const set = new Set(categories);
    list = list.filter((p) => set.has(p.category_id ?? "none"));
  }
  return list;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** The catalog order unless a sort is chosen; parts without a code sort after coded ones. */
export function sortParts(
  parts: readonly PartRow[],
  sort: ListSort | null,
  stockOf: (id: string) => number,
): PartRow[] {
  if (!sort) return [...parts];
  const dir = sort.dir === "desc" ? -1 : 1;
  const index = new Map(parts.map((p, i) => [p.id, i]));
  const tie = (a: PartRow, b: PartRow) => (index.get(a.id) ?? 0) - (index.get(b.id) ?? 0);
  const out = [...parts];
  switch (sort.key) {
    case "name":
      return out.sort((a, b) => collator.compare(a.name, b.name) * dir || tie(a, b));
    case "stock":
      return out.sort((a, b) => (stockOf(a.id) - stockOf(b.id)) * dir || tie(a, b));
    default:
      return out.sort((a, b) => {
        if (a.code && b.code) return collator.compare(a.code, b.code) * dir || tie(a, b);
        if (a.code || b.code) return a.code ? -1 : 1;
        return tie(a, b);
      });
  }
}

export interface PartListInputs {
  categories: readonly { id: string; name: string }[];
  stockOf: (id: string) => number;
  /** Contracts §105.9: what Reorder reads — on-hand minus what open work orders hold (on-hand without it). */
  availableOf?: (id: string) => number;
  locale: string;
  currency: string | null;
  /** Contracts §72.2: the latest movement of a part, or null (never moved). */
  lastMovementOf: (id: string) => number | null;
  /** A time as a date on the part's site's calendar (`2026-10-01`; null: an org-wide part). */
  dateOf: (ms: number, siteId: string | null) => string;
  /** Contracts §76.5: the person's sites by name, for the Site filter. */
  sites?: ReadonlyArray<readonly [string, string]>;
}

/**
 * The order-up-to hint of a part as a number for the CSV, or empty (contracts §72.1), read on
 * available when the caller hands it in (contracts §105.9).
 */
export function reorderOf(p: PartRow, availableOf: (id: string) => number): number | null {
  return reorderQty(availableOf(p.id), p);
}

export function usePartListDef(inputs: PartListInputs): ListDef<PartRow> {
  const { t } = useLingui();
  const { categories, stockOf, locale, currency, lastMovementOf, dateOf, sites = [] } = inputs;
  const reorderBase = inputs.availableOf ?? stockOf;
  const siteName = new Map(sites);
  const staleOptions = [...STALE_DAYS_CHOICES]
    .sort((a, b) => a - b)
    .map((days) => ({
      value: staleValue(days),
      label: t`Not moved for ${days} days`,
    }));
  const fields: FilterField[] = [
    {
      key: "site",
      label: t`Site`,
      kind: "select",
      anyLabel: t`Every site`,
      options: [
        ...sites.map(([value, label]) => ({ value, label })),
        { value: SHARED_PARTS, label: t`All sites (shared)` },
      ],
      chip: (v) => {
        if (v === SHARED_PARTS) return t`All sites (shared) only`;
        const name = siteName.get(v) ?? v;
        return t`${name} and all sites`;
      },
    },
    {
      key: "stock",
      label: t`Stock`,
      kind: "select",
      anyLabel: t`Any stock`,
      options: [
        { value: "below", label: t`Below minimum` },
        { value: "over", label: t`Over maximum` },
        ...staleOptions,
      ],
    },
    {
      key: "category",
      label: t`Category`,
      kind: "select",
      anyLabel: t`Any category`,
      options: categories.map((c) => ({ value: c.id, label: c.name })),
    },
  ];
  const sorts: SortChoice[] = [
    { key: "code", label: t`Code`, defaultDir: "asc" },
    { key: "name", label: t`Name`, defaultDir: "asc" },
    { key: "stock", label: t`Stock`, defaultDir: "asc" },
  ];
  const columns: ListColumn<PartRow>[] = [
    { key: "code", header: t`Code`, text: (p) => p.code ?? "" },
    { key: "name", header: t`Name`, text: (p) => p.name },
    { key: "bin", header: t`Bin`, text: (p) => p.bin ?? "" },
    // Contracts §59.3: the CSV writes the numbers plain and the unit in a column of its own.
    {
      key: "stock",
      header: t`Stock`,
      text: (p) => formatQty(stockOf(p.id), p.unit, locale),
      csv: (p) => csvNumber(stockOf(p.id)),
      numeric: true,
    },
    {
      key: "min",
      header: t`Minimum`,
      text: (p) => (p.min_qty === null ? "" : formatQty(p.min_qty, p.unit, locale)),
      csv: (p) => csvNumber(p.min_qty),
      numeric: true,
    },
    {
      key: "max",
      header: t`Maximum`,
      text: (p) => (p.max_qty === null ? "" : formatQty(p.max_qty, p.unit, locale)),
      csv: (p) => csvNumber(p.max_qty),
      numeric: true,
    },
    {
      key: "reorder",
      header: t`Reorder`,
      text: (p) => {
        const qty = reorderOf(p, reorderBase);
        return qty === null ? "" : formatQty(qty, p.unit, locale);
      },
      csv: (p) => csvNumber(reorderOf(p, reorderBase)),
      numeric: true,
    },
    { key: "unit", header: t`Unit`, text: (p) => p.unit, csvOnly: true },
    {
      key: "cost",
      header: t`Unit cost`,
      text: (p) => (p.unit_cost === null ? "" : formatUnitPrice(p.unit_cost, locale, currency)),
      csv: (p) => unitPriceText(p.unit_cost),
      numeric: true,
      format: "price",
    },
    {
      key: "last_movement",
      header: t`Last movement`,
      text: (p) => {
        const at = lastMovementOf(p.id);
        return at === null ? t`never` : dateOf(at, p.site_id);
      },
      csv: (p) => {
        const at = lastMovementOf(p.id);
        return at === null ? "" : dateOf(at, p.site_id);
      },
    },
    // Contracts §109.5: on hand − what open work orders hold (the figure Reorder reads); the last
    // column, so no reader's position moves.
    {
      key: "available",
      header: t`Available`,
      text: (p) => formatQty(reorderBase(p.id), p.unit, locale),
      csv: (p) => csvNumber(reorderBase(p.id)),
      numeric: true,
    },
  ];
  return {
    list: "parts",
    spec: PART_LIST_SPEC,
    fields,
    sorts,
    defaultSort: t`Code`,
    columns,
    builtIns: [],
  };
}
