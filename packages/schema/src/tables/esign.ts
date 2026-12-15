import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { appendOnlyColumns, id } from "./common.ts";
import { asset, site } from "./core.ts";
import { person } from "./people.ts";
import { SIGNATURE_MEANINGS } from "./pm.ts";
import { work_order } from "./work.ts";

/**
 * How long a password confirmation stays good for its signature (contracts §108.4): the answer's
 * clock (HLC physical time) may be at most this much after the proof's `at`.
 */
export const SIGNATURE_PROOF_TTL_MS = 10 * 60 * 1000;

/**
 * «<person> confirmed their password to sign <item> of <work order> as <meaning>» (contracts
 * §108.5–108.6, migration `00NN_electronic_records`): an append-only fact the server writes as an
 * instance-signed op when `POST /api/esign/proof` checked the password; a signature answer in
 * electronic records mode names it (`checklist_result.proof_id`). Read with its work order, written
 * by the server only. `by` is the system actor; `person_id` the signer; `at` the server's time.
 */
export const signature_proof = sqliteTable(
  "signature_proof",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    work_order_id: text("work_order_id")
      .notNull()
      .references(() => work_order.id),
    person_id: text("person_id")
      .notNull()
      .references(() => person.id),
    item_id: text("item_id").notNull(),
    /** The asset of a round the signature is for (contracts §62); null = the main asset. */
    asset_id: text("asset_id").references(() => asset.id),
    meaning: text("meaning", { enum: SIGNATURE_MEANINGS }).notNull(),
    ...appendOnlyColumns(),
  },
  (t) => [
    index("signature_proof_wo_idx").on(t.work_order_id, t.at),
    index("signature_proof_site_idx").on(t.site_id),
  ],
);
