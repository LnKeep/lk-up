import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { appendOnlyColumns, id } from "./common.ts";
import { ATTACHABLE_ENTITIES } from "./work.ts";

/**
 * `audio` is a voice note (contracts §161). The column has no CHECK constraint, so a new value needs
 * no migration (a phone does not run Zod on pulled rows, contracts §83).
 */
export const ATTACHMENT_KINDS = ["photo", "document", "audio", "other"] as const;

/**
 * Content-addressed blob metadata (plan 5.2). Rows are written by the server when an upload
 * completes; bytes live in `blobs/` in the data dir. Not an op target: clients learn about
 * blobs through `attachment_link` and fetch them from `GET /blobs/:sha` (plan 5.11).
 */
export const blobs = sqliteTable("blobs", {
  sha256: text("sha256").primaryKey(),
  size: integer("size").notNull(),
  mime: text("mime").notNull(),
  created_at: integer("created_at").notNull(),
  created_by: text("created_by").notNull(),
});

/**
 * Append-only link between a blob and an entity. Ops arrive before bytes ("operations first,
 * then blobs"), so there is deliberately no FK to `blobs`.
 */
export const attachment_link = sqliteTable(
  "attachment_link",
  {
    id: id(),
    blob_sha: text("blob_sha").notNull(),
    entity: text("entity", { enum: ATTACHABLE_ENTITIES }).notNull(),
    entity_id: text("entity_id").notNull(),
    kind: text("kind", { enum: ATTACHMENT_KINDS }).notNull().default("other"),
    /**
     * Contracts §83: a marked-up photo names the photo it was drawn on (the original's
     * `blob_sha`, never another marked-up copy); null for every other link. Migration
     * `00NN_photo_markup`.
     */
    source_sha: text("source_sha"),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("attachment_link_entity_idx").on(t.entity, t.entity_id),
    index("attachment_link_blob_idx").on(t.blob_sha),
  ],
);
