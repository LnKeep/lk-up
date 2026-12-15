import { z } from "zod";
import { MAX_FILE_BYTES_CAP } from "../tables/core.ts";
import type { document, document_link, document_revision } from "../tables/documents.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import {
  appendBase,
  appendPair,
  editableCreateBase,
  Sha256HexSchema,
  ShortText,
  UlidSchema,
  updateOf,
} from "./common.ts";
import {
  DocumentAccessClassSchema,
  DocumentKindSchema,
  DocumentLinkEntitySchema,
} from "./enums.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

export const DOCUMENT_DESCRIPTION_MAX = 5_000;
export const DOCUMENT_FILE_NAME_MAX = 255;
export const DOCUMENT_LABEL_MAX = 40;
export const DOCUMENT_NOTE_MAX = 2_000;

// document (contracts §27) ------------------------------------------------------------------

const documentFields = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    title: ShortText,
    description: z.string().max(DOCUMENT_DESCRIPTION_MAX).nullable().optional(),
    kind: DocumentKindSchema.default("manual"),
    /** `restricted` parses; only the instance may write it (`restricted_server_only`, contracts §50). */
    access_class: DocumentAccessClassSchema.default("general"),
    current_revision_id: UlidSchema.nullable().optional(),
  })
  .strict();

export const DocumentInsertSchema = documentFields;
export const DocumentUpdateSchema = updateOf(documentFields).strict();
export type DocumentInsert = z.infer<typeof DocumentInsertSchema>;
export type DocumentUpdate = z.infer<typeof DocumentUpdateSchema>;
type DocumentRow = typeof document.$inferInsert;
type _DocOk = Assert<Extends<DocumentInsert, DocumentRow>>;
type _DocKeys = Assert<SameKeys<DocumentInsert, Omit<DocumentRow, SyncColumns>>>;

// document_revision -------------------------------------------------------------------------

const revisionFields = z.object({
  ...appendBase,
  document_id: UlidSchema,
  blob_sha: Sha256HexSchema,
  file_name: z.string().trim().min(1).max(DOCUMENT_FILE_NAME_MAX),
  mime: z.string().trim().min(1).max(255),
  size: z.number().int().nonnegative().max(MAX_FILE_BYTES_CAP),
  label: z.string().trim().min(1).max(DOCUMENT_LABEL_MAX).nullable().optional(),
  note: z.string().trim().min(1).max(DOCUMENT_NOTE_MAX).nullable().optional(),
});
const revisionPair = appendPair(revisionFields);
export const DocumentRevisionAppendSchema = revisionPair.append;
export const DocumentRevisionRetractSchema = revisionPair.retract;
export type DocumentRevisionAppend = z.infer<typeof DocumentRevisionAppendSchema>;
type DocumentRevisionRow = typeof document_revision.$inferInsert;
type _RevOk = Assert<Extends<DocumentRevisionAppend, DocumentRevisionRow>>;
type _RevKeys = Assert<SameKeys<DocumentRevisionAppend, DocumentRevisionRow>>;

// document_link -----------------------------------------------------------------------------

const linkFields = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    document_id: UlidSchema,
    entity: DocumentLinkEntitySchema,
    entity_id: UlidSchema,
    pinned: z.boolean().default(false),
  })
  .strict();

export const DocumentLinkInsertSchema = linkFields;
/**
 * Patches of a link. Unlink is a delete; linking the same document to the same record again
 * reuses the deleted row, so an update may also clear `deleted_at` / `deleted_by` (to null only).
 */
export const DocumentLinkUpdateSchema = updateOf(linkFields)
  .extend({ deleted_at: z.null().optional(), deleted_by: z.null().optional() })
  .strict();
export type DocumentLinkInsert = z.infer<typeof DocumentLinkInsertSchema>;
export type DocumentLinkUpdate = z.infer<typeof DocumentLinkUpdateSchema>;
type DocumentLinkRow = typeof document_link.$inferInsert;
type _LinkOk = Assert<Extends<DocumentLinkInsert, DocumentLinkRow>>;
type _LinkKeys = Assert<SameKeys<DocumentLinkInsert, Omit<DocumentLinkRow, SyncColumns>>>;
