// The vendor list's filters, sorts and columns (contracts §84.1, the bar of §56/§70): the search
// over the name, the contact, the phone and the email; the site — a site shows its own vendors and
// the org-wide ones, «Whole organization» only the org-wide ones; sort by name or by how many
// assets name the vendor. The default order is by name. Contracts §110.6: the Documents filter —
// vendors with a deciding document that expires within 30 days (`expiring`) or has expired
// (`expired`) on the device's date, the daily digest's «Vendor documents expiring» link.

import { useLingui } from "@lingui/react/macro";
import { decidingDocuments, type VendorDocLike, vendorDocState } from "@lkup/schema";
import type { FilterField, ListColumn, ListDef, SortChoice } from "../../components/list/types.ts";
import type { ListQuery, ListSort, QuerySpec } from "../list-query.ts";
import type { VendorRow } from "../vendors.ts";

/** The Site filter's value for the org-wide vendors. */
export const ORG_WIDE = "org";

/** The Documents filter's values (contracts §110.6). */
export const VENDOR_DOC_FILTERS = ["expiring", "expired"] as const;
export type VendorDocFilter = (typeof VENDOR_DOC_FILTERS)[number];

export const VENDOR_LIST_SPEC: QuerySpec = {
  filters: [
    { key: "site", single: true },
    { key: "documents", values: VENDOR_DOC_FILTERS },
  ],
  sorts: ["name", "assets"],
  search: true,
};

export interface VendorListRow extends VendorRow {
  /** Live assets that name the vendor. */
  assets: number;
  /** Live parts that name the vendor. */
  parts: number;
  /** Contracts §110.6: the states its deciding documents are in today (expiring, expired). */
  docs: readonly VendorDocFilter[];
}

/**
 * Contracts §110.6: per vendor, whether some deciding document (§101.6) expires within 30 days or
 * has expired on `today` (`YYYY-MM-DD`).
 */
export function vendorDocStates(
  docs: readonly VendorDocLike[],
  today: string,
): Map<string, VendorDocFilter[]> {
  const out = new Map<string, VendorDocFilter[]>();
  for (const d of decidingDocuments(docs)) {
    const { state } = vendorDocState(d.valid_until, today);
    if (state !== "expiring" && state !== "expired") continue;
    const list = out.get(d.vendor_id) ?? [];
    if (!list.includes(state)) list.push(state);
    out.set(d.vendor_id, list);
  }
  return out;
}

/** The live vendors with their counts of live assets and parts. */
export function vendorListRows(
  vendors: readonly VendorRow[],
  assets: readonly { vendor_id?: string | null }[],
  parts: readonly { vendor_id?: string | null }[],
  docStates: ReadonlyMap<string, readonly VendorDocFilter[]> = new Map(),
): VendorListRow[] {
  const count = (rows: readonly { vendor_id?: string | null }[]) => {
    const out = new Map<string, number>();
    for (const r of rows) if (r.vendor_id) out.set(r.vendor_id, (out.get(r.vendor_id) ?? 0) + 1);
    return out;
  };
  const byAsset = count(assets);
  const byPart = count(parts);
  return vendors
    .filter((v) => !v.deleted)
    .map((v) => ({
      ...v,
      assets: byAsset.get(v.id) ?? 0,
      parts: byPart.get(v.id) ?? 0,
      docs: docStates.get(v.id) ?? [],
    }));
}

export function filterVendors(rows: readonly VendorListRow[], query: ListQuery): VendorListRow[] {
  const site = query.filters.site?.[0] ?? null;
  const docs = query.filters.documents ?? [];
  const needle = query.q.trim().toLowerCase();
  return rows.filter((r) => {
    if (docs.length > 0 && !docs.some((d) => (r.docs as readonly string[]).includes(d))) {
      return false;
    }
    if (site === ORG_WIDE && r.site_id !== null) return false;
    if (site !== null && site !== ORG_WIDE && r.site_id !== null && r.site_id !== site) {
      return false;
    }
    if (needle !== "") {
      const hay = [r.name, r.contact, r.phone, r.email].filter(Boolean).join(" ").toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function byName(a: VendorListRow, b: VendorListRow): number {
  return collator.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** By name unless a sort is chosen. */
export function sortVendors(
  rows: readonly VendorListRow[],
  sort: ListSort | null,
): VendorListRow[] {
  const out = [...rows];
  if (!sort) return out.sort(byName);
  const dir = sort.dir === "desc" ? -1 : 1;
  if (sort.key === "assets") return out.sort((a, b) => (a.assets - b.assets) * dir || byName(a, b));
  return out.sort((a, b) => byName(a, b) * dir);
}

export interface VendorListInputs {
  /** The person's sites by name; the Site filter offers them with «Whole organization». */
  sites: ReadonlyArray<readonly [string, string]>;
}

export function useVendorListDef(inputs: VendorListInputs): ListDef<VendorListRow> {
  const { t } = useLingui();
  const siteName = new Map(inputs.sites);
  const siteLabel = (id: string | null) =>
    id === null ? t`Whole organization` : (siteName.get(id) ?? id);
  const fields: FilterField[] = [
    {
      key: "site",
      label: t`Site`,
      kind: "select",
      anyLabel: t`Every site`,
      options: [
        ...inputs.sites.map(([value, label]) => ({ value, label })),
        { value: ORG_WIDE, label: t`Whole organization` },
      ],
      chip: (v) => {
        if (v === ORG_WIDE) return t`Whole organization only`;
        const name = siteName.get(v) ?? v;
        return t`${name} and the whole organization`;
      },
    },
    {
      key: "documents",
      label: t`Documents`,
      kind: "multi",
      options: [
        { value: "expiring", label: t`Expiring within 30 days` },
        { value: "expired", label: t`Expired` },
      ],
    },
  ];
  const sorts: SortChoice[] = [
    { key: "name", label: t`Name`, defaultDir: "asc" },
    { key: "assets", label: t`Assets`, defaultDir: "desc" },
  ];
  const columns: ListColumn<VendorListRow>[] = [
    { key: "name", header: t`Name`, text: (r) => r.name },
    { key: "site", header: t`Scope`, text: (r) => siteLabel(r.site_id) },
    { key: "contact", header: t`Contact`, text: (r) => r.contact ?? "" },
    { key: "phone", header: t`Phone`, text: (r) => r.phone ?? "" },
    { key: "email", header: t`Email`, text: (r) => r.email ?? "" },
    { key: "website", header: t`Website`, text: (r) => r.website ?? "" },
    { key: "assets", header: t`Assets`, text: (r) => String(r.assets), numeric: true },
    { key: "parts", header: t`Parts`, text: (r) => String(r.parts), numeric: true },
  ];
  return {
    list: "vendors",
    spec: VENDOR_LIST_SPEC,
    fields,
    sorts,
    defaultSort: t`Name`,
    columns,
    builtIns: [],
  };
}
