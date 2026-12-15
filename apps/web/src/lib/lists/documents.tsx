// The document list's filters, sorts and columns (contracts §70.1, the bar of §56): the search
// over the title, the description, the current file's name and label (as before); the site (a
// person with several), the kind (a document's category: manual, drawing…), the current file's
// type (PDF, image, text, other, no file yet), pinned (linked somewhere with "keep it offline")
// and updated in a period (the document or its newest file, on the site's calendar); sort by
// title or updated. The default order is by title, as before.

import { useLingui } from "@lingui/react/macro";
import { DOCUMENT_KINDS, type DocumentKind } from "@lkup/schema";
import type { FilterField, ListColumn, ListDef, SortChoice } from "../../components/list/types.ts";
import {
  currentRevisionOf,
  type DocumentIndex,
  type DocumentRow,
  type FileKind,
  fileKind,
  linksOf,
  revisionName,
  useDocumentKindLabels,
} from "../documents.tsx";
import type { ListQuery, ListSort, QuerySpec } from "../list-query.ts";
import { dateInZone } from "../wo-form.ts";
import { parsePeriod, periodMatcher } from "./dates.ts";
import { usePeriodOptions } from "./work-orders.tsx";

/** The type of a document's current file; `none` before its first file arrives. */
export const DOCUMENT_FILE_GROUPS = ["pdf", "image", "text", "other", "none"] as const;
export type DocumentFileGroup = FileKind | "none";

export const DOCUMENT_LIST_SPEC: QuerySpec = {
  filters: [
    { key: "site", single: true },
    { key: "kind", values: DOCUMENT_KINDS },
    { key: "file", values: DOCUMENT_FILE_GROUPS },
    { key: "pinned", values: ["yes", "no"], single: true },
    { key: "updated", single: true },
  ],
  sorts: ["title", "updated"],
  search: true,
};

export interface DocumentListRow {
  id: string;
  title: string;
  kind: DocumentKind;
  siteId: string;
  /** The current revision's name ("Rev B", or the day), "" without a file. */
  revision: string;
  file: DocumentFileGroup;
  /** Title, description, the file's name and label, lower-cased: what the search reads. */
  haystack: string;
  links: number;
  pinned: boolean;
  /** The document's last change or its newest file, whichever is later. */
  updated: number;
}

export function documentListRows(index: DocumentIndex, locale: string): DocumentListRow[] {
  return index.documents.map((doc: DocumentRow) => {
    const revision = currentRevisionOf(doc, index);
    const links = linksOf(index, doc.id);
    const newest = index.revisionsOf.get(doc.id)?.[0]?.at ?? 0;
    return {
      id: doc.id,
      title: doc.title,
      kind: doc.kind,
      siteId: doc.site_id,
      revision: revision ? revisionName(revision, locale) : "",
      file: revision ? fileKind(revision.mime, revision.file_name) : "none",
      haystack: [doc.title, doc.description ?? "", revision?.file_name ?? "", revision?.label ?? ""]
        .join(" ")
        .toLowerCase(),
      links: links.length,
      pinned: links.some((l) => l.pinned),
      updated: Math.max(doc.updated_at || 0, doc.created_at || 0, newest),
    };
  });
}

export interface DocumentFilterContext {
  now: number;
  zoneOf(siteId: string): string;
}

export function filterDocuments(
  rows: readonly DocumentListRow[],
  query: ListQuery,
  ctx: DocumentFilterContext,
): DocumentListRow[] {
  const f = query.filters;
  const needle = query.q.trim().toLowerCase();
  const site = f.site?.[0] ?? null;
  const kinds = f.kind?.length ? new Set<string>(f.kind) : null;
  const files = f.file?.length ? new Set<string>(f.file) : null;
  const pinned = f.pinned?.[0] ?? null;
  const period = f.updated?.[0] ? parsePeriod(f.updated[0]) : null;
  const updated = period ? periodMatcher(period, ctx.now) : null;
  return rows.filter((r) => {
    if (site && r.siteId !== site) return false;
    if (kinds && !kinds.has(r.kind)) return false;
    if (files && !files.has(r.file)) return false;
    if (pinned === "yes" && !r.pinned) return false;
    if (pinned === "no" && r.pinned) return false;
    if (updated && !updated(r.updated, ctx.zoneOf(r.siteId))) return false;
    if (needle !== "" && !r.haystack.includes(needle)) return false;
    return true;
  });
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function byTitle(a: DocumentListRow, b: DocumentListRow): number {
  return collator.compare(a.title, b.title) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** By title unless a sort is chosen. */
export function sortDocuments(
  rows: readonly DocumentListRow[],
  sort: ListSort | null,
): DocumentListRow[] {
  const out = [...rows];
  if (!sort) return out.sort(byTitle);
  const dir = sort.dir === "desc" ? -1 : 1;
  if (sort.key === "updated") {
    return out.sort((a, b) => (a.updated - b.updated) * dir || byTitle(a, b));
  }
  return out.sort((a, b) => byTitle(a, b) * dir);
}

export interface DocumentListInputs {
  /** The person's sites by name; the Site filter shows only with two or more. */
  sites: ReadonlyArray<readonly [string, string]>;
  zoneOf(siteId: string): string;
}

export function useDocumentListDef(inputs: DocumentListInputs): ListDef<DocumentListRow> {
  const { t } = useLingui();
  const kinds = useDocumentKindLabels();
  const periods = usePeriodOptions();
  const { sites, zoneOf } = inputs;
  const siteName = new Map(sites);
  const fileWords: Record<DocumentFileGroup, string> = {
    pdf: t`PDF`,
    image: t`Image`,
    text: t`Text`,
    other: t`Other file`,
    none: t`No file yet`,
  };
  const fields: FilterField[] = [];
  if (sites.length > 1) {
    fields.push({
      key: "site",
      label: t`Site`,
      kind: "select",
      anyLabel: t`Every site`,
      options: sites.map(([value, label]) => ({ value, label })),
    });
  }
  fields.push(
    {
      key: "kind",
      label: t`Kind`,
      kind: "multi",
      options: DOCUMENT_KINDS.map((k) => ({ value: k, label: kinds[k] })),
    },
    {
      key: "file",
      label: t`File type`,
      kind: "multi",
      options: DOCUMENT_FILE_GROUPS.map((g) => ({ value: g, label: fileWords[g] })),
    },
    {
      key: "pinned",
      label: t`Pinned`,
      kind: "select",
      anyLabel: t`Pinned or not`,
      options: [
        { value: "yes", label: t`Pinned somewhere` },
        { value: "no", label: t`Not pinned` },
      ],
    },
    {
      key: "updated",
      label: t`Updated`,
      kind: "period",
      anyLabel: t`Any time`,
      options: periods,
    },
  );
  const sorts: SortChoice[] = [
    { key: "title", label: t`Title`, defaultDir: "asc" },
    { key: "updated", label: t`Updated`, defaultDir: "desc" },
  ];
  const columns: ListColumn<DocumentListRow>[] = [
    { key: "title", header: t`Title`, text: (r) => r.title },
    { key: "kind", header: t`Kind`, text: (r) => kinds[r.kind] },
    ...(sites.length > 1
      ? [
          {
            key: "site",
            header: t`Site`,
            text: (r: DocumentListRow) => siteName.get(r.siteId) ?? "",
          },
        ]
      : []),
    { key: "revision", header: t`Current revision`, text: (r) => r.revision },
    { key: "file", header: t`File type`, text: (r) => fileWords[r.file] },
    {
      key: "links",
      header: t`Linked to`,
      text: (r) => String(r.links),
      numeric: true,
    },
    {
      key: "updated",
      header: t`Updated`,
      text: (r) => (r.updated ? dateInZone(r.updated, zoneOf(r.siteId)) : ""),
    },
  ];
  return {
    list: "documents",
    spec: DOCUMENT_LIST_SPEC,
    fields,
    sorts,
    defaultSort: t`Title`,
    columns,
    builtIns: [],
  };
}
