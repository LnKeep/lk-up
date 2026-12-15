import { z } from "zod";
import type { signature_proof } from "../tables/esign.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { appendBase, appendPair, UlidSchema } from "./common.ts";
import { SignatureMeaningSchema } from "./enums.ts";
import { ChecklistItemIdSchema } from "./pm.ts";

// signature_proof (contracts §108.6) -----------------------------------------------------------

/**
 * The server's record that a person confirmed their password to sign one item of a work order
 * with a meaning. Written by the server only (instance-signed ops); the matrix denies everyone.
 */
const signatureProofFields = z.object({
  ...appendBase,
  site_id: UlidSchema,
  work_order_id: UlidSchema,
  person_id: UlidSchema,
  item_id: ChecklistItemIdSchema,
  asset_id: UlidSchema.nullable().optional(),
  meaning: SignatureMeaningSchema,
});
const signatureProofPair = appendPair(signatureProofFields);
export const SignatureProofAppendSchema = signatureProofPair.append;
export const SignatureProofRetractSchema = signatureProofPair.retract;
export type SignatureProofAppend = z.infer<typeof SignatureProofAppendSchema>;
type SignatureProofRow = typeof signature_proof.$inferInsert;
type _SpOk = Assert<Extends<SignatureProofAppend, SignatureProofRow>>;
type _SpKeys = Assert<SameKeys<SignatureProofAppend, SignatureProofRow>>;
