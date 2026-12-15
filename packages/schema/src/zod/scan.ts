import { z } from "zod";
import { SCAN_MOMENTS, SCAN_REASON_MAX, type scan_confirmation } from "../tables/scan.ts";
import { REQUIRE_SCAN } from "../tables/work.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import { appendBase, appendPair, UlidSchema } from "./common.ts";

/** `require_scan` of a work order or a schedule (contracts §89). */
export const RequireScanSchema = z.enum(REQUIRE_SCAN);
export type RequireScan = z.infer<typeof RequireScanSchema>;

export const ScanMomentSchema = z.enum(SCAN_MOMENTS);
export type ScanMoment = z.infer<typeof ScanMomentSchema>;

// scan_confirmation (contracts §89.1) ----------------------------------------------------------

/**
 * A scan at the machine, or a manager's confirmation by hand: the work order, the asset whose label
 * was scanned (its main asset or a listed one of a round), the moment, and — by hand only — the
 * reason (required then, absent for a scan).
 */
const scanConfirmationFields = z.object({
  ...appendBase,
  site_id: UlidSchema,
  work_order_id: UlidSchema,
  asset_id: UlidSchema,
  moment: ScanMomentSchema,
  manual: z.boolean().optional(),
  reason: z.string().trim().min(1).max(SCAN_REASON_MAX).nullable().optional(),
});
const scanConfirmationPair = appendPair(scanConfirmationFields);
const reasonFitsManual = (v: {
  manual?: boolean | undefined;
  reason?: string | null | undefined;
}) => (v.manual === true ? v.reason != null : v.reason == null);
const reasonFitsManualMessage = {
  message: "scan_reason: a confirmation by hand needs a reason, a scan has none",
  path: ["reason"],
};
export const ScanConfirmationAppendSchema = scanConfirmationPair.append.refine(
  reasonFitsManual,
  reasonFitsManualMessage,
);
export const ScanConfirmationRetractSchema = scanConfirmationPair.retract.refine(
  reasonFitsManual,
  reasonFitsManualMessage,
);
export type ScanConfirmationAppend = z.infer<typeof ScanConfirmationAppendSchema>;
type ScanConfirmationRow = typeof scan_confirmation.$inferInsert;
type _ScOk = Assert<Extends<ScanConfirmationAppend, ScanConfirmationRow>>;
type _ScKeys = Assert<SameKeys<ScanConfirmationAppend, ScanConfirmationRow>>;
