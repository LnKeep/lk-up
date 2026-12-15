import { z } from "zod";
import type { attachment_link } from "../tables/blobs.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { appendBase, appendPair, Sha256HexSchema, UlidSchema } from "./common.ts";
import { AttachableEntitySchema, AttachmentKindSchema } from "./enums.ts";

const attachmentFields = z.object({
  ...appendBase,
  blob_sha: Sha256HexSchema,
  /** Contracts §87.1: a certification's scan too, beside the commentable entities. */
  entity: AttachableEntitySchema,
  entity_id: UlidSchema,
  kind: AttachmentKindSchema.default("other"),
  /** Contracts §83: the original photo a marked-up copy was drawn on. */
  source_sha: Sha256HexSchema.nullable().optional(),
});
const attachmentPair = appendPair(attachmentFields);

/**
 * Contracts §83: only a photo names a source, and never itself (a copy drawn on its own bytes is
 * not a marked-up copy).
 */
export function markupSourceOk(v: {
  kind?: string | undefined;
  blob_sha?: string | undefined;
  source_sha?: string | null | undefined;
}): boolean {
  if (v.source_sha == null) return true;
  return v.kind === "photo" && v.source_sha !== v.blob_sha;
}
const markupSourceMessage = {
  message: "source_sha belongs to a photo and names another blob",
  path: ["source_sha"],
};
export const AttachmentLinkAppendSchema = attachmentPair.append.refine(
  markupSourceOk,
  markupSourceMessage,
);
export const AttachmentLinkRetractSchema = attachmentPair.retract.refine(
  markupSourceOk,
  markupSourceMessage,
);
export type AttachmentLinkAppend = z.infer<typeof AttachmentLinkAppendSchema>;
type AttachmentLinkRow = typeof attachment_link.$inferInsert;
type _AlOk = Assert<Extends<AttachmentLinkAppend, AttachmentLinkRow>>;
type _AlKeys = Assert<SameKeys<AttachmentLinkAppend, AttachmentLinkRow>>;
