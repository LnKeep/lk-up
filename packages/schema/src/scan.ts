// Scan confirmation of presence (contracts §89), pure: what a work order's `require_scan` asks for,
// whether a moment has been confirmed — by a scan of the label or by hand — and the one word the
// export and the Reports read. Shared by the web (the card's buttons, the round, Reports) and the
// server (`work-orders.csv`). Soft: nothing here refuses a write; a missing scan is a visible fact.

import { REQUIRE_SCAN } from "./tables/work.ts";
import type { RequireScan, ScanMoment } from "./zod/scan.ts";

/** A work order's or a schedule's `require_scan`, `none` for anything else (an old row). */
export function requireScanOf(value: unknown): RequireScan {
  return typeof value === "string" && (REQUIRE_SCAN as readonly string[]).includes(value)
    ? (value as RequireScan)
    : "none";
}

/** Which moments a `require_scan` asks a scan for. */
export function scanNeeds(value: unknown): { start: boolean; close: boolean } {
  const r = requireScanOf(value);
  return { start: r === "start" || r === "both", close: r === "close" || r === "both" };
}

/** One `scan_confirmation` as the verdict reads it. */
export interface ScanFact {
  work_order_id: string;
  asset_id: string;
  moment: ScanMoment;
  manual: boolean;
  /** False for a retract row and for a retracted one: not counted. */
  live: boolean;
}

/**
 * How one moment stands: confirmed by a scan, confirmed by hand only, or missing. A scan wins over
 * a confirmation by hand (someone stood at the machine after all).
 */
export type ScanMark = "scan" | "manual" | "missing";

/** The mark of `moment` among a work order's confirmations (any asset, live rows only). */
export function momentMark(facts: readonly ScanFact[], moment: ScanMoment): ScanMark {
  let manual = false;
  for (const f of facts) {
    if (!f.live || f.moment !== moment) continue;
    if (!f.manual) return "scan";
    manual = true;
  }
  return manual ? "manual" : "missing";
}

/** Whether a listed asset of a round has been confirmed (any moment names it, contracts §89.1). */
export function assetConfirmed(facts: readonly ScanFact[], assetId: string): boolean {
  return facts.some((f) => f.live && f.asset_id === assetId);
}

/** What the verdict needs of a work order. */
export interface ScanWorkOrder {
  status?: unknown;
  require_scan?: unknown;
  /** No asset, no label: the requirement does not apply. */
  asset_id?: unknown;
}

/**
 * Each moment the work order asks a scan for and has reached — start once it has left `open`, close
 * once it is done or closed — with its mark; null where nothing is asked or not yet due.
 */
export interface ScanVerdict {
  start: ScanMark | null;
  close: ScanMark | null;
}

const FINISHED = new Set(["done", "closed"]);

export function scanVerdict(wo: ScanWorkOrder, facts: readonly ScanFact[]): ScanVerdict {
  const needs = scanNeeds(wo.require_scan);
  const hasAsset = typeof wo.asset_id === "string" && wo.asset_id !== "";
  const status = typeof wo.status === "string" ? wo.status : "open";
  return {
    start: needs.start && hasAsset && status !== "open" ? momentMark(facts, "start") : null,
    close: needs.close && hasAsset && FINISHED.has(status) ? momentMark(facts, "close") : null,
  };
}

/**
 * `work-orders.csv` `scan` (contracts §89.2): `no` when a moment due was not confirmed, else
 * `manual` when one was confirmed by hand, else `yes`; empty when nothing is asked or due yet.
 */
export function scanCsv(verdict: ScanVerdict): "" | "yes" | "no" | "manual" {
  const marks = [verdict.start, verdict.close].filter((m): m is ScanMark => m !== null);
  if (marks.length === 0) return "";
  if (marks.includes("missing")) return "no";
  return marks.includes("manual") ? "manual" : "yes";
}

/** A `scan_confirmation` row (projection or replica fields) as a fact, or null when it is not one. */
export function scanFactOf(
  fields: Readonly<Record<string, unknown>>,
  live: boolean,
): ScanFact | null {
  const { work_order_id, asset_id, moment } = fields;
  if (typeof work_order_id !== "string" || typeof asset_id !== "string") return null;
  if (moment !== "start" && moment !== "close" && moment !== "item") return null;
  return {
    work_order_id,
    asset_id,
    moment,
    manual: fields.manual === true || fields.manual === 1,
    live,
  };
}
