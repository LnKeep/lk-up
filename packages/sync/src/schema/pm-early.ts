// A PM work order made ahead of its lead time (contracts §163). «Do it now» on the asset page
// creates the order the server's generator would create for that planned date, under the very same
// derived id (`pmWorkOrderId`). Two phones that pressed it offline, or a phone that pressed it
// while the generator's lead time began, therefore propose the same id: the authority keeps the
// first and refuses the later `create` as `already_exists`. That is not a problem for its person —
// the order exists, the pull brings it — so the refusal is dropped without asking (`quietRefusal`
// of the `work_order` policy), the way a scan-reorder's derived purchase order is (contracts §145.3).

import type { Op } from "../op.ts";

/**
 * Contracts §163: a `create` of a work order that names a PM schedule (`source_pm_id`) refused
 * `already_exists` is dropped silently. A work order made by hand has a random id and is never
 * refused this way; everything else about a PM order stays as visible as any other refusal.
 */
export function quietPmEarlyRefusal(op: Op, reason: string): boolean {
  return (
    op.entity === "work_order" &&
    op.kind === "create" &&
    reason === "already_exists" &&
    op.payload.source_pm_id != null
  );
}
