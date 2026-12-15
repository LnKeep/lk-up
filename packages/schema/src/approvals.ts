// Approvals of work orders (plan 6.1 П2; contracts §78): the pure rule the authority's
// `approval_required`, the card, the list and the server's approvals rule share. A work order
// **needs approval** when the organization set `approval_over`, its expected cost (`expectedCost`
// of `labor.ts`) is above it, and the latest live decision of its `approval` rows is not an
// `approved` whose `amount` covers the expected cost — a later `rejected` cancels an earlier
// `approved`; a `requested` decides nothing.

import { roundMoney } from "./labor.ts";
import type { APPROVAL_DECISIONS } from "./tables/work.ts";

export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

/** One live `approval` row of a work order, as the rule reads it. */
export interface ApprovalLine {
  id: string;
  decision: ApprovalDecision;
  amount: number | null;
  at: number;
  /**
   * The row's op HLC (fixed width: plain text order is clock order). Rows that both carry one are
   * ordered by it — causal, so a decision made after seeing another is later whatever the devices'
   * clocks say; else by `at`, then id.
   */
  hlc?: string;
}

function later(a: ApprovalLine, b: ApprovalLine): boolean {
  if (a.hlc !== undefined && b.hlc !== undefined && a.hlc !== b.hlc) return a.hlc > b.hlc;
  return a.at > b.at || (a.at === b.at && a.id > b.id);
}

/** The latest row of `rows` (by HLC, else `at`, then id), any decision; null without one. */
export function latestApproval(rows: Iterable<ApprovalLine>): ApprovalLine | null {
  let last: ApprovalLine | null = null;
  for (const row of rows) if (last === null || later(row, last)) last = row;
  return last;
}

/** The latest `approved` or `rejected` of `rows`; a `requested` decides nothing. */
export function latestDecision(rows: Iterable<ApprovalLine>): ApprovalLine | null {
  let last: ApprovalLine | null = null;
  for (const row of rows) {
    if (row.decision === "requested") continue;
    if (last === null || later(row, last)) last = row;
  }
  return last;
}

/**
 * Whether a work order of expected cost `cost` needs approval under `threshold` (null = approvals
 * off) given its live approval rows (contracts §78.1).
 */
export function needsApproval(
  threshold: number | null,
  cost: number,
  rows: Iterable<ApprovalLine>,
): boolean {
  if (threshold === null || !Number.isFinite(cost)) return false;
  if (!(roundMoney(cost) > roundMoney(threshold))) return false;
  const last = latestDecision(rows);
  return !(
    last !== null &&
    last.decision === "approved" &&
    last.amount !== null &&
    roundMoney(last.amount) >= roundMoney(cost)
  );
}

/**
 * Whether a work order waits for a manager (the list's «Approval: waiting», the home board's line;
 * contracts §78.4): held with `waiting_approval` and nobody has decided since the latest request —
 * its latest approval row is a `requested` one (or there is none: held by hand). After an approval
 * the server takes it back from the hold; after a rejection it is the asker's turn.
 */
export function waitingForApproval(
  status: unknown,
  holdReason: unknown,
  rows: Iterable<ApprovalLine>,
): boolean {
  if (status !== "on_hold" || holdReason !== "waiting_approval") return false;
  const latest = latestApproval(rows);
  return latest === null || latest.decision === "requested";
}
