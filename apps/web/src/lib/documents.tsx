// Documents with revisions (plan 4.2, 4.3 item 3; contracts §27): the rows the screens read from
// the replica, the current revision of a document, what is linked (and pinned) to a record, the
// writes that link, pin and unlink, the wording of kinds, and who may write. Pure functions over
// a store (`ReadableStore`) so the prefetcher and the tests share them; the hooks only bind the view.

import { useLingui } from "@lingui/react/macro";
import {
  type Actor,
  canWrite,
  DOCUMENT_KINDS,
  DOCUMENT_LINK_ENTITIES,
  type DocumentKind,
  type DocumentLinkEntity,
} from "@lkup/schema";
import type { AppendRow, EditableState, LocalWrite, ReadableStore } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useStore } from "../sync/replica.ts";

export interface DocumentRow {
  id: string;
  site_id: string;
  title: string;
  description: string | null;
  kind: DocumentKind;
  current_revision_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface RevisionRow {
  id: string;
  document_id: string;
  blob_sha: string;
  file_name: string;
  mime: string;
  size: number;
  label: string | null;
  note: string | null;
  by: string;
  at: number;
  /** The op's clock: the tie-break of two revisions stamped the same millisecond. */
  hlc: string;
}

export interface LinkRow {
  id: string;
  site_id: string;
  document_id: string;
  entity: DocumentLinkEntity;
  entity_id: string;
  pinned: boolean;
  deleted: boolean;
}

/** A record a document is (or may be) linked to. */
export interface LinkTarget {
  entity: DocumentLinkEntity;
  id: string;
}

export function isDocumentKind(value: unknown): value is DocumentKind {
  return typeof value === "string" && (DOCUMENT_KINDS as readonly string[]).includes(value);
}

export function isLinkEntity(value: unknown): value is DocumentLinkEntity {
  return typeof value === "string" && (DOCUMENT_LINK_ENTITIES as readonly string[]).includes(value);
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function toDocumentRow(s: EditableState): DocumentRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id") ?? "",
    title: fieldString(s, "title") ?? "",
    description: fieldString(s, "description"),
    kind: isDocumentKind(s.fields.kind) ? s.fields.kind : "manual",
    current_revision_id: fieldString(s, "current_revision_id"),
    created_at: num(s.fields.created_at),
    updated_at: num(s.fields.updated_at),
  };
}

export function toRevisionRow(r: AppendRow): RevisionRow {
  return {
    id: r.entity_id,
    document_id: fieldString(r, "document_id") ?? "",
    blob_sha: fieldString(r, "blob_sha") ?? "",
    file_name: fieldString(r, "file_name") ?? "",
    mime: fieldString(r, "mime") ?? "application/octet-stream",
    size: num(r.fields.size),
    label: fieldString(r, "label"),
    note: fieldString(r, "note"),
    by: fieldString(r, "by") ?? r.actor_id,
    at: num(r.fields.at),
    hlc: r.hlc,
  };
}

export function toLinkRow(s: EditableState): LinkRow {
  return {
    id: s.entity_id,
    site_id: fieldString(s, "site_id") ?? "",
    document_id: fieldString(s, "document_id") ?? "",
    entity: isLinkEntity(s.fields.entity) ? s.fields.entity : "asset",
    entity_id: fieldString(s, "entity_id") ?? "",
    pinned: s.fields.pinned === true,
    deleted: Boolean(s.fields.deleted_at),
  };
}

/** Newest first: by `at`, then by the op's clock. */
export function compareRevisions(a: RevisionRow, b: RevisionRow): number {
  if (a.at !== b.at) return b.at - a.at;
  return a.hlc < b.hlc ? 1 : a.hlc > b.hlc ? -1 : 0;
}

export interface DocumentIndex {
  /** Live documents (restricted ones never reach the replica in 2a). */
  documents: DocumentRow[];
  byId: Map<string, DocumentRow>;
  /** Live (not retracted) revisions per document, newest first. */
  revisionsOf: Map<string, RevisionRow[]>;
  /** Every revision by id, retracted ones included (a pointer may still name one). */
  revisionById: Map<string, RevisionRow>;
  /** Every link, unlinked (soft-deleted) ones included: linking again revives the row. */
  links: LinkRow[];
}

export const EMPTY_INDEX: DocumentIndex = {
  documents: [],
  byId: new Map(),
  revisionsOf: new Map(),
  revisionById: new Map(),
  links: [],
};

/** Documents, their revisions and their links from a store (the view or the replica). */
export function indexDocuments(store: ReadableStore | null): DocumentIndex {
  if (!store) return EMPTY_INDEX;
  const documents: DocumentRow[] = [];
  for (const s of store.scan("document")) {
    if (s.cls !== "editable" || s.fields.deleted_at) continue;
    if (s.fields.access_class === "restricted") continue;
    documents.push(toDocumentRow(s));
  }
  documents.sort((a, b) => a.title.localeCompare(b.title) || (a.id < b.id ? -1 : 1));
  const revisionsOf = new Map<string, RevisionRow[]>();
  const revisionById = new Map<string, RevisionRow>();
  for (const r of store.scan("document_revision")) {
    if (r.cls !== "row") continue;
    const row = toRevisionRow(r);
    revisionById.set(row.id, row);
    if (r.retracted_by !== null) continue;
    const list = revisionsOf.get(row.document_id) ?? [];
    list.push(row);
    revisionsOf.set(row.document_id, list);
  }
  for (const list of revisionsOf.values()) list.sort(compareRevisions);
  const links: LinkRow[] = [];
  for (const s of store.scan("document_link")) {
    if (s.cls === "editable") links.push(toLinkRow(s));
  }
  return {
    documents,
    byId: new Map(documents.map((d) => [d.id, d])),
    revisionsOf,
    revisionById,
    links,
  };
}

/**
 * The revision a document opens with: the one `current_revision_id` names; the newest live one
 * when the pointer is not set (yet) or names a revision this device does not have or that was
 * retracted; null without any revision.
 */
export function currentRevisionOf(doc: DocumentRow, index: DocumentIndex): RevisionRow | null {
  const live = index.revisionsOf.get(doc.id) ?? [];
  const named = doc.current_revision_id ? index.revisionById.get(doc.current_revision_id) : null;
  if (named && live.some((r) => r.id === named.id)) return named;
  return live[0] ?? null;
}

/** Live links of a document. */
export function linksOf(index: DocumentIndex, documentId: string): LinkRow[] {
  return index.links.filter((l) => !l.deleted && l.document_id === documentId);
}

/** The link row of a document and a record, unlinked ones included (to revive it). */
export function findLink(
  index: DocumentIndex,
  documentId: string,
  target: LinkTarget,
): LinkRow | undefined {
  const rows = index.links.filter(
    (l) => l.document_id === documentId && l.entity === target.entity && l.entity_id === target.id,
  );
  return rows.find((l) => !l.deleted) ?? rows[0];
}

export interface LinkedDocument {
  document: DocumentRow;
  revision: RevisionRow | null;
  /** Pinned on any of the records asked about. */
  pinned: boolean;
  /** The links that put it on the list (the record's own first). */
  links: LinkRow[];
  /** Linked to the first record asked about (not only through the others, e.g. the asset). */
  direct: boolean;
}

/**
 * The live documents linked to any of `targets` (a work order and its asset), each once: pinned
 * first, then by title. `direct` says whether the first target has its own link.
 */
export function linkedDocuments(
  index: DocumentIndex,
  targets: readonly LinkTarget[],
): LinkedDocument[] {
  const byDoc = new Map<string, LinkedDocument>();
  targets.forEach((target, i) => {
    for (const link of index.links) {
      if (link.deleted || link.entity !== target.entity || link.entity_id !== target.id) continue;
      const doc = index.byId.get(link.document_id);
      if (!doc) continue;
      let item = byDoc.get(doc.id);
      if (!item) {
        item = {
          document: doc,
          revision: currentRevisionOf(doc, index),
          pinned: false,
          links: [],
          direct: false,
        };
        byDoc.set(doc.id, item);
      }
      item.links.push(link);
      item.pinned ||= link.pinned;
      if (i === 0) item.direct = true;
    }
  });
  return [...byDoc.values()].sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) || a.document.title.localeCompare(b.document.title),
  );
}

/**
 * The files this device keeps pinned (contracts §27): the current revision of every live
 * document with a live pinned link on an asset, a location or a work order the person can read —
 * one that is in the store and not deleted.
 */
export function pinnedShas(store: ReadableStore | null): Set<string> {
  const out = new Set<string>();
  if (!store) return out;
  const index = indexDocuments(store);
  for (const link of index.links) {
    if (link.deleted || !link.pinned) continue;
    const target = store.get(link.entity, link.entity_id);
    if (target?.cls !== "editable" || target.fields.deleted_at) continue;
    const doc = index.byId.get(link.document_id);
    const revision = doc ? currentRevisionOf(doc, index) : null;
    if (revision?.blob_sha) out.add(revision.blob_sha);
  }
  return out;
}

/**
 * Every file a document revision in the store names (retracted ones included): what this device
 * may keep in its document cache (contracts §27, §50).
 */
export function revisionShas(store: ReadableStore | null): Set<string> {
  const out = new Set<string>();
  if (!store) return out;
  for (const r of store.scan("document_revision")) {
    const sha = r.fields.blob_sha;
    if (typeof sha === "string" && sha !== "") out.add(sha);
  }
  return out;
}

/** The size of every file a revision in the store names (contracts §74.2: the prefetch's cap). */
export function revisionSizes(store: ReadableStore | null): Map<string, number> {
  const out = new Map<string, number>();
  if (!store) return out;
  for (const r of store.scan("document_revision")) {
    const sha = r.fields.blob_sha;
    const size = Number(r.fields.size);
    if (typeof sha === "string" && sha !== "" && Number.isFinite(size)) out.set(sha, size);
  }
  return out;
}

/**
 * The write that links a document to a record: a revived row when the pair was unlinked before
 * (the UI keeps one link per pair), else a new one on the document's site. `null` when a live
 * link already exists and its `pinned` is already what is asked.
 */
export function linkWrite(
  index: DocumentIndex,
  doc: DocumentRow,
  target: LinkTarget,
  pinned: boolean,
): LocalWrite | null {
  const existing = findLink(index, doc.id, target);
  if (existing && !existing.deleted) {
    return existing.pinned === pinned
      ? null
      : { entity: "document_link", entity_id: existing.id, kind: "update", payload: { pinned } };
  }
  if (existing) {
    return {
      entity: "document_link",
      entity_id: existing.id,
      kind: "update",
      payload: { deleted_at: null, deleted_by: null, pinned },
    };
  }
  return {
    entity: "document_link",
    kind: "create",
    payload: {
      site_id: doc.site_id,
      document_id: doc.id,
      entity: target.entity,
      entity_id: target.id,
      pinned,
    },
  };
}

/** Pin or unpin a live link. */
export function pinWrite(link: LinkRow, pinned: boolean): LocalWrite {
  return { entity: "document_link", entity_id: link.id, kind: "update", payload: { pinned } };
}

/** Unlink = soft delete of the link. */
export function unlinkWrite(link: LinkRow): LocalWrite {
  return { entity: "document_link", entity_id: link.id, kind: "delete", payload: {} };
}

/** May this person add documents, upload, link and pin on `siteId` (technician and up)? */
export function mayWriteDocuments(actor: Actor | null, siteId: string | null): boolean {
  if (!actor || !siteId) return false;
  return canWrite(actor, "document", "create", { site_id: siteId }).ok;
}

/** May this person add documents on any of their sites? */
export function mayAddDocuments(actor: Actor | null): boolean {
  return (actor?.site_ids ?? []).some((site) => mayWriteDocuments(actor, site));
}

/** May this person delete the document (manager and up on its site)? */
export function mayDeleteDocument(actor: Actor | null, doc: DocumentRow): boolean {
  return actor !== null && canWrite(actor, "document", "delete", { site_id: doc.site_id }).ok;
}

/** Documents, revisions and links of the view (this person's pending writes on top). */
export function useDocumentIndex(): DocumentIndex {
  const store = useStore();
  return useMemo(() => indexDocuments(store), [store]);
}

/** Wording of the document kinds; a hook because the lingui macro binds `t` to the component. */
export function useDocumentKindLabels(): Record<DocumentKind, string> {
  const { t } = useLingui();
  return {
    manual: t`Manual`,
    drawing: t`Drawing`,
    procedure: t`Procedure`,
    datasheet: t`Datasheet`,
    certificate: t`Certificate`,
    other: t({ message: "Other", context: "document kind" }),
  };
}

/** "Rev B", or the day it was uploaded when the revision has no label. */
export function revisionName(revision: RevisionRow, locale: string): string {
  if (revision.label) return revision.label;
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(revision.at);
}

/** PDFs open in the in-app viewer; everything else is downloaded. */
export function isPdf(mime: string, fileName = ""): boolean {
  return mime === "application/pdf" || (mime === "" && fileName.toLowerCase().endsWith(".pdf"));
}

/** How a file can be shown inside the app: a PDF, an image, plain text, or not at all. */
export type FileKind = "pdf" | "image" | "text" | "other";

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|heic|bmp)$/i;
const TEXT_EXT = /\.(txt|csv|log)$/i;

/**
 * The file's kind by its type (contracts §61.1), by its name when the type is missing or generic:
 * `image/*` → image; `text/plain`, `text/csv` → text (shown in a frame as plain text).
 */
export function fileKind(mime: string, fileName = ""): FileKind {
  if (isPdf(mime, fileName)) return "pdf";
  const type = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (type.startsWith("image/")) return "image";
  if (type === "text/plain" || type === "text/csv") return "text";
  if (type === "" || type === "application/octet-stream") {
    if (IMAGE_EXT.test(fileName)) return "image";
    if (TEXT_EXT.test(fileName)) return "text";
  }
  return "other";
}
