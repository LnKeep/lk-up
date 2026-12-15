// The procedure list's filters, sorts and columns (contracts §70.1, the bar of §56): the search
// over the titles (as before); the site — a site shows its own procedures and the org-wide ones
// (as before), «Whole organization» only the org-wide ones; whether the checklist asks for a
// signature; updated in a period; Active / Inactive / All as `show` (no `show` = Active, the
// list as it always opened); sort by title or updated. The default order is by title.

import { useLingui } from "@lingui/react/macro";
import type { EntityState } from "@lkup/sync";
import type { FilterField, ListColumn, ListDef, SortChoice } from "../../components/list/types.ts";
import { fieldString } from "../../sync/replica.ts";
import type { ListQuery, ListSort, QuerySpec } from "../list-query.ts";
import { checklistOf } from "../pm.ts";
import { schedulesUsing } from "../procedures.ts";
import { dateInZone } from "../wo-form.ts";
import { parsePeriod, periodMatcher } from "./dates.ts";
import { usePeriodOptions } from "./work-orders.tsx";

/** The Site filter's value for the org-wide procedures. */
export const ORG_WIDE = "org";

export const PROCEDURE_LIST_SPEC: QuerySpec = {
  filters: [
    { key: "site", single: true },
    { key: "signature", values: ["yes", "no"], single: true },
    { key: "updated", single: true },
    { key: "show", values: ["inactive", "all"], single: true },
  ],
  sorts: ["title", "updated"],
  search: true,
};

export interface ProcedureListRow {
  id: string;
  title: string;
  /** Null: the whole organization. */
  site: string | null;
  version: number;
  items: number;
  schedules: number;
  active: boolean;
  signature: boolean;
  updated: number;
}

export function procedureListRows(
  procedures: readonly EntityState[],
  schedules: readonly EntityState[],
): ProcedureListRow[] {
  const out: ProcedureListRow[] = [];
  for (const p of procedures) {
    if (p.cls !== "editable" || p.fields.deleted_at != null) continue;
    const checklist = checklistOf(p.fields.checklist);
    const items = checklist?.items ?? [];
    const updated = Number(p.fields.updated_at ?? p.fields.created_at ?? 0);
    out.push({
      id: p.entity_id,
      title: fieldString(p, "title") ?? "",
      site: fieldString(p, "site_id"),
      version: checklist?.version ?? 1,
      items: items.filter((i) => i.kind !== "section").length,
      schedules: schedulesUsing(schedules, p.entity_id),
      active: p.fields.active !== false,
      signature: items.some((i) => i.kind === "signature"),
      updated: Number.isFinite(updated) ? updated : 0,
    });
  }
  return out;
}

export interface ProcedureFilterContext {
  now: number;
  /** The zone of a site; an org-wide procedure is read in the first site's. */
  zoneOf(siteId: string | null): string;
}

export function filterProcedures(
  rows: readonly ProcedureListRow[],
  query: ListQuery,
  ctx: ProcedureFilterContext,
): ProcedureListRow[] {
  const f = query.filters;
  const needle = query.q.trim().toLowerCase();
  const site = f.site?.[0] ?? null;
  const signature = f.signature?.[0] ?? null;
  const show = f.show?.[0] ?? "active";
  const period = f.updated?.[0] ? parsePeriod(f.updated[0]) : null;
  const updated = period ? periodMatcher(period, ctx.now) : null;
  return rows.filter((r) => {
    if (show === "active" && !r.active) return false;
    if (show === "inactive" && r.active) return false;
    if (site === ORG_WIDE && r.site !== null) return false;
    if (site !== null && site !== ORG_WIDE && r.site !== null && r.site !== site) return false;
    if (signature === "yes" && !r.signature) return false;
    if (signature === "no" && r.signature) return false;
    if (updated && !updated(r.updated, ctx.zoneOf(r.site))) return false;
    if (needle !== "" && !r.title.toLowerCase().includes(needle)) return false;
    return true;
  });
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function byTitle(a: ProcedureListRow, b: ProcedureListRow): number {
  return collator.compare(a.title, b.title) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** By title unless a sort is chosen. */
export function sortProcedures(
  rows: readonly ProcedureListRow[],
  sort: ListSort | null,
): ProcedureListRow[] {
  const out = [...rows];
  if (!sort) return out.sort(byTitle);
  const dir = sort.dir === "desc" ? -1 : 1;
  if (sort.key === "updated") {
    return out.sort((a, b) => (a.updated - b.updated) * dir || byTitle(a, b));
  }
  return out.sort((a, b) => byTitle(a, b) * dir);
}

export interface ProcedureListInputs {
  /** The person's sites by name; the Site filter offers them with «Whole organization». */
  sites: ReadonlyArray<readonly [string, string]>;
  zoneOf(siteId: string | null): string;
}

export function useProcedureListDef(inputs: ProcedureListInputs): ListDef<ProcedureListRow> {
  const { t } = useLingui();
  const periods = usePeriodOptions();
  const { sites, zoneOf } = inputs;
  const siteName = new Map(sites);
  const siteLabel = (id: string | null) => (id === null ? t`All sites` : (siteName.get(id) ?? id));
  const fields: FilterField[] = [
    {
      key: "site",
      label: t`Site`,
      kind: "select",
      anyLabel: t`Every site`,
      options: [
        ...sites.map(([value, label]) => ({ value, label })),
        { value: ORG_WIDE, label: t`Whole organization` },
      ],
      chip: (v) => {
        if (v === ORG_WIDE) return t`Whole organization only`;
        const name = siteName.get(v) ?? v;
        return t`${name} and the whole organization`;
      },
    },
    {
      key: "signature",
      label: t`Signature`,
      kind: "select",
      anyLabel: t`With or without`,
      options: [
        { value: "yes", label: t`Asks for a signature` },
        { value: "no", label: t`No signature` },
      ],
    },
    {
      key: "updated",
      label: t`Updated`,
      kind: "period",
      anyLabel: t`Any time`,
      options: periods,
    },
    {
      key: "show",
      label: t`Show`,
      kind: "select",
      anyLabel: t`Active`,
      options: [
        { value: "inactive", label: t`Inactive` },
        { value: "all", label: t`All` },
      ],
    },
  ];
  const sorts: SortChoice[] = [
    { key: "title", label: t`Title`, defaultDir: "asc" },
    { key: "updated", label: t`Updated`, defaultDir: "desc" },
  ];
  const columns: ListColumn<ProcedureListRow>[] = [
    { key: "title", header: t`Title`, text: (r) => r.title },
    { key: "site", header: t`Site`, text: (r) => siteLabel(r.site) },
    { key: "items", header: t`Items`, text: (r) => String(r.items), numeric: true },
    { key: "version", header: t`Version`, text: (r) => String(r.version), numeric: true },
    {
      key: "signature",
      header: t`Signature`,
      text: (r) => (r.signature ? t`Yes` : t`No`),
    },
    { key: "schedules", header: t`PM schedules`, text: (r) => String(r.schedules), numeric: true },
    { key: "active", header: t`Status`, text: (r) => (r.active ? t`Active` : t`Inactive`) },
    {
      key: "updated",
      header: t`Updated`,
      text: (r) => (r.updated ? dateInZone(r.updated, zoneOf(r.site)) : ""),
    },
  ];
  return {
    list: "procedures",
    spec: PROCEDURE_LIST_SPEC,
    fields,
    sorts,
    defaultSort: t`Title`,
    columns,
    builtIns: [],
  };
}
