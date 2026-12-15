import { sql } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { appendOnlyColumns, editableColumns, id } from "./common.ts";
import { site } from "./core.ts";
import { person } from "./people.ts";

/** What a document is (contracts §27); `manual` is the default. */
export const DOCUMENT_KINDS = [
  "manual",
  "drawing",
  "procedure",
  "datasheet",
  "certificate",
  "other",
] as const;

/**
 * Who may read a document: `general` = everyone of its site (operators too, plan 4.1).
 * `restricted` (contracts §50) lives on the server only: never in a replica, the document cache
 * or `/blobs`; an admin opens it, a technician or manager of its site with a live
 * `document_grant`, an operator never. Only the instance's own ops may create one or move a
 * document to or from it (`restricted_server_only`).
 */
export const DOCUMENT_ACCESS_CLASSES = ["general", "restricted"] as const;

/** Records a document can be linked (and pinned) to. */
export const DOCUMENT_LINK_ENTITIES = ["asset", "location", "work_order"] as const;

/**
 * A manual, drawing or procedure of a site with its revisions (plan 4.2, 4.3 item 3; contracts
 * §27). The file is the current revision's blob; `current_revision_id` is null until the first
 * revision arrives. A new revision is one `document_revision` append plus one update of this
 * pointer; two uploads made offline both stay in the history and LWW picks the current one.
 */
export const document = sqliteTable(
  "document",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    title: text("title").notNull(),
    description: text("description"),
    kind: text("kind", { enum: DOCUMENT_KINDS }).notNull().default("manual"),
    access_class: text("access_class", { enum: DOCUMENT_ACCESS_CLASSES })
      .notNull()
      .default("general"),
    current_revision_id: text("current_revision_id").references(
      (): AnySQLiteColumn => document_revision.id,
    ),
    ...editableColumns(),
  },
  (t) => [index("document_site_idx").on(t.site_id)],
);

/**
 * One uploaded file of a document (contracts §27), append-only: the bytes are a blob like any
 * attachment (no FK to `blobs`: ops arrive before bytes). No revision numbers from the authority:
 * the history is ordered by `at` and shows `label` ("Rev B", "2024-03") when there is one.
 */
export const document_revision = sqliteTable(
  "document_revision",
  {
    id: id(),
    document_id: text("document_id")
      .notNull()
      .references((): AnySQLiteColumn => document.id),
    blob_sha: text("blob_sha").notNull(),
    file_name: text("file_name").notNull(),
    mime: text("mime").notNull(),
    /** Bytes, at most `MAX_FILE_BYTES_CAP` (the org's own limit is `maxFileBytes`, contracts §74.1). */
    size: integer("size").notNull(),
    label: text("label"),
    note: text("note"),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("document_revision_document_idx").on(t.document_id, t.at),
    index("document_revision_blob_idx").on(t.blob_sha),
  ],
);

/**
 * A document shown on an asset, a location or a work order (contracts §27); `pinned` asks every
 * device that reads the record to keep the current revision offline. `site_id` is the document's.
 * Unlink = soft delete; the UI reuses a deleted link by clearing `deleted_at` (at most one live
 * link per document and record is the UI's rule, not an invariant).
 */
export const document_link = sqliteTable(
  "document_link",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    document_id: text("document_id")
      .notNull()
      .references(() => document.id),
    entity: text("entity", { enum: DOCUMENT_LINK_ENTITIES }).notNull(),
    entity_id: text("entity_id").notNull(),
    pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
    ...editableColumns(),
  },
  (t) => [
    index("document_link_document_idx").on(t.document_id),
    index("document_link_entity_idx").on(t.entity, t.entity_id),
  ],
);

/**
 * Who may open a restricted document besides the admins (contracts §50), server-only like
 * `pair_request`: never synced, written by the admin endpoints. A grant is live until
 * `revoked_at` is set; at most one live grant per document and person (a partial unique index).
 * `granted_by` / `revoked_by` are the admins' person ids.
 */
export const document_grant = sqliteTable(
  "document_grant",
  {
    id: id(),
    document_id: text("document_id")
      .notNull()
      .references(() => document.id),
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    granted_by: text("granted_by").notNull(),
    granted_at: integer("granted_at").notNull(),
    revoked_by: text("revoked_by"),
    revoked_at: integer("revoked_at"),
  },
  (t) => [
    uniqueIndex("document_grant_live_uq")
      .on(t.document_id, t.person_id)
      .where(sql`${t.revoked_at} IS NULL`),
    index("document_grant_person_idx").on(t.person_id),
  ],
);
