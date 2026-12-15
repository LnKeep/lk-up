// Scan confirmation of presence on the work order page (contracts §89), as pure functions: which
// label a scan accepts, the `scan_confirmation` appends, and when Start, Done or a round asset's
// answers wait for a scan. Soft: these gate the buttons of this device only — the authority
// refuses nothing, and a moment passed without a scan stays visible («Done without scan»).

import {
  assetConfirmed,
  momentMark,
  type ScanFact,
  type ScanMark,
  type ScanMoment,
  scanFactOf,
  scanNeeds,
  scanVerdict,
} from "@lkup/schema";
import type { EntityState, Payload } from "@lkup/sync";
import { parseAssetQr } from "./asset-qr.ts";

/** Why a scanned text does not confirm. */
export type LabelRefusal =
  /** Not an asset label's QR (a typed code, another site's URL, a plant QR …). */
  | "not_label"
  /** The label of another LineKeeper Up server. */
  | "other_instance"
  /** A label of this server, but of an asset this moment does not accept. */
  | "other_asset";

export type LabelCheck = { ok: true; assetId: string } | { ok: false; why: LabelRefusal };

/**
 * Whether a scanned text is the label of one of the `accepted` assets (contracts §89.1): only a
 * label's QR (`https://qr.linekeeper.net/a/<id>?s=<instance>`, or the bare id it encodes) — never a
 * typed code, which anyone could read off a photo — of this server (a label without `s=` is taken
 * as this server's), naming an accepted asset.
 */
export function labelConfirms(
  text: string,
  accepted: readonly string[],
  instanceId: string | null,
): LabelCheck {
  const target = parseAssetQr(text);
  if (target === null || !("id" in target)) return { ok: false, why: "not_label" };
  if (target.instance_id !== null && instanceId !== null && target.instance_id !== instanceId)
    return { ok: false, why: "other_instance" };
  return accepted.includes(target.id)
    ? { ok: true, assetId: target.id }
    : { ok: false, why: "other_asset" };
}

/** The live confirmations of one work order from the replica (retract rows and struck rows out). */
export function scanFactsOf(rows: Iterable<EntityState>, workOrderId: string): ScanFact[] {
  const out: ScanFact[] = [];
  for (const row of rows) {
    if (row.cls !== "row" || row.fields.work_order_id !== workOrderId) continue;
    if (row.fields.retracts != null) continue;
    const fact = scanFactOf(row.fields, row.retracted_by === null);
    if (fact) out.push(fact);
  }
  return out;
}

/** Every work order's live confirmations in one pass (the bulk dialog, Reports). */
export function scanFactsByWorkOrder(rows: Iterable<EntityState>): Map<string, ScanFact[]> {
  const out = new Map<string, ScanFact[]>();
  for (const row of rows) {
    if (row.cls !== "row" || row.fields.retracts != null) continue;
    const fact = scanFactOf(row.fields, row.retracted_by === null);
    if (!fact) continue;
    const list = out.get(fact.work_order_id);
    if (list) list.push(fact);
    else out.set(fact.work_order_id, [fact]);
  }
  return out;
}

/** The `scan_confirmation` append of a scan or, with a reason, of a confirmation by hand. */
export function scanPayload(
  wo: { id: string; site_id: string },
  assetId: string,
  moment: ScanMoment,
  manualReason?: string,
): Payload {
  const payload: Payload = {
    site_id: wo.site_id,
    work_order_id: wo.id,
    asset_id: assetId,
    moment,
  };
  if (manualReason !== undefined) {
    payload.manual = true;
    payload.reason = manualReason.trim();
  }
  return payload;
}

/** What the gates read of a work order. */
export interface ScanSubject {
  status: string;
  require_scan: unknown;
  /** The main asset; none = nothing to scan, nothing asked. */
  asset_id: string | null;
}

function applies(wo: ScanSubject): boolean {
  return wo.asset_id !== null && wo.asset_id !== "";
}

/** Start waits for a scan of the main asset (`start` / `both`, none yet). */
export function startNeedsScan(wo: ScanSubject, facts: readonly ScanFact[]): boolean {
  return (
    applies(wo) && scanNeeds(wo.require_scan).start && momentMark(facts, "start") === "missing"
  );
}

/** Done waits for a scan of one of the work order's assets (`close` / `both`, none yet). */
export function closeNeedsScan(wo: ScanSubject, facts: readonly ScanFact[]): boolean {
  return (
    applies(wo) && scanNeeds(wo.require_scan).close && momentMark(facts, "close") === "missing"
  );
}

/**
 * A listed asset of a round waits for its own scan before its answers (`start` / `both`): any
 * confirmation naming it counts.
 */
export function itemNeedsScan(
  wo: ScanSubject,
  facts: readonly ScanFact[],
  assetId: string,
): boolean {
  return applies(wo) && scanNeeds(wo.require_scan).start && !assetConfirmed(facts, assetId);
}

/** What stands between the checklist of one asset and its answers, if anything. */
export type AnswerGate = { moment: "start"; assetId: string } | { moment: "item"; assetId: string };

/**
 * The scan the checklist of `slotAssetId` (null = the main asset) waits for: on a work order still
 * `open` the first answer starts it (contracts §60.1), so the start scan comes first; then a
 * round's listed asset waits for its own. Null = the answers are free.
 */
export function answerGate(
  wo: ScanSubject,
  facts: readonly ScanFact[],
  slotAssetId: string | null,
): AnswerGate | null {
  if (!applies(wo)) return null;
  if (wo.status === "open" && startNeedsScan(wo, facts))
    return { moment: "start", assetId: wo.asset_id as string };
  if (slotAssetId !== null && slotAssetId !== wo.asset_id && itemNeedsScan(wo, facts, slotAssetId))
    return { moment: "item", assetId: slotAssetId };
  return null;
}

/**
 * Contracts §96.4: the work order list's «Without scan» chip — done or closed while it asked for a
 * close scan that nobody made (a confirmation by hand counts as confirmed: the card says so).
 */
export function doneWithoutScan(wo: ScanSubject, facts: readonly ScanFact[]): boolean {
  return scanVerdict(wo, facts).close === "missing";
}

/** One moment as the card's fact shows it. */
export type MomentState = ScanMark | "waiting";

/**
 * The moments the work order asks a scan for, each with its state: confirmed (by a scan or by
 * hand), `missing` once reached without one (start: the work order left `open`; close: done or
 * closed), else `waiting`. Empty when nothing is asked.
 */
export function scanMoments(
  wo: ScanSubject,
  facts: readonly ScanFact[],
): Array<{ moment: "start" | "close"; state: MomentState }> {
  if (!applies(wo)) return [];
  const needs = scanNeeds(wo.require_scan);
  const finished = wo.status === "done" || wo.status === "closed";
  const state = (moment: "start" | "close", reached: boolean): MomentState => {
    const mark = momentMark(facts, moment);
    return mark !== "missing" || reached ? mark : "waiting";
  };
  const out: Array<{ moment: "start" | "close"; state: MomentState }> = [];
  if (needs.start) out.push({ moment: "start", state: state("start", wo.status !== "open") });
  if (needs.close) out.push({ moment: "close", state: state("close", finished) });
  return out;
}
