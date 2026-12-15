// Electronic records mode, 21 CFR Part 11 ready (contracts §108), checked on the authority and
// predicted on the device by the same pure functions:
//   - `reason_required` (§108.2–108.3): with the mode on (`org.settings.electronic_records`), a
//     change of a finished record needs a reason — (a) a `work_order` update or delete while its
//     status is `done` or `closed` (except the closing step `done → closed`), (b) an append or a
//     retract of a checklist answer, labour entry, cost or parts movement of such a work order,
//     (c) on a signed work order a change of its checklist answers (except the next signature), (d)
//     a reopen transition (from `done` / `closed` to anything but `closed`). The reason travels as
//     the op metadata key `_reason` (signed, logged, never merged), or for (d) as the row's own
//     `reason`. The server's own ops never need one; creates never do. One waiver (§166.4): the
//     first labour row of a quick fix, by its assignee — part of the birth of a work order that
//     is born `done`.
//   - `signature_password_required` / `signature_proof_expired` / `signature_proof_used` (§108.4):
//     with the mode on, a signature answer names the `signature_proof` the server wrote when the
//     signer typed their password — the same person, work order, item (and asset of a round) and
//     meaning, at most `SIGNATURE_PROOF_TTL_MS` before the answer's clock, used by no other answer.
//
// Every judgement reads only state and the op (the HLC's physical time, never the wall clock), so a
// replay or a recovery judges the same. The refusal sentences follow the code so an old phone,
// which shows the raw reason under Details, says something a person can act on.

import {
  electronicRecordsOn,
  SIGNATURE_PROOF_TTL_MS,
  type SignatureMeaning,
  SYSTEM_ACTOR_ID,
  signatureMeaningOf,
} from "@lkup/schema";
import { hlcPhysical } from "../hlc.ts";
import type { Op, Payload } from "../op.ts";
import type { Invariant, StateLookup, StateScan } from "../policy.ts";
import type { EntityState } from "../state.ts";

export const REASON_REQUIRED = "reason_required";
export const SIGNATURE_PASSWORD_REQUIRED = "signature_password_required";
export const SIGNATURE_PROOF_EXPIRED = "signature_proof_expired";
export const SIGNATURE_PROOF_USED = "signature_proof_used";

/** The authority's full refusal for a missing reason: the code, then words for old phones. */
export const REASON_REQUIRED_TEXT = `${REASON_REQUIRED}: electronic records mode — a change of a done, closed or signed work order needs a reason; make it again from the updated app`;
/** The authority's full refusal for a signature without the server's password confirmation. */
export const SIGNATURE_PASSWORD_REQUIRED_TEXT = `${SIGNATURE_PASSWORD_REQUIRED}: electronic records mode — a signature needs the signer's password; sign again from the updated app while connected to the server`;

/** The op metadata key that carries the reason for a change (contracts §108.3). */
export const CHANGE_REASON_KEY = "_reason";
/** The longest reason, after trimming (the transition row's `ShortText`). */
export const CHANGE_REASON_MAX = 200;

/** Why a change needs a reason (contracts §108.2), or null when it does not. */
export type ReasonNeed = "locked" | "signed" | "reopen";

/** What the rule reads of an op: the device's `LocalWrite` plus who writes it. */
export interface ReasonOp {
  entity: string;
  entity_id?: string;
  kind: string;
  payload: Payload;
  actor_id: string;
}

/** Children of a work order whose changes on a finished one need a reason (§108.2 b). */
export const REASON_CHILD_ENTITIES: ReadonlySet<string> = new Set([
  "checklist_result",
  "labor_entry",
  "additional_cost",
  "inventory_movement",
]);

const FINISHED: ReadonlySet<unknown> = new Set(["done", "closed"]);
/** What the closing step `done → closed` may write besides the status (§108.2 a). */
const CLOSING_FIELDS: ReadonlySet<string> = new Set([
  "status",
  "closed_at",
  "closed_by",
  "updated_at",
]);

/** A valid reason (trimmed, 1–200 characters), or null. */
export function changeReasonText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t.length > 0 && t.length <= CHANGE_REASON_MAX ? t : null;
}

/** Whether the organization has electronic records mode on (the live `org` row). */
export function electronicRecordsOnIn(scan: StateScan): boolean {
  for (const o of scan("org")) {
    if (o.cls === "editable" && o.fields.deleted_at == null) {
      return electronicRecordsOn(o.fields.settings);
    }
  }
  return false;
}

/** A live fact of its own: not cancelled, and not itself a retract row. */
function liveRow(s: EntityState): s is Extract<EntityState, { cls: "row" }> {
  return s.cls === "row" && s.retracted_by === null && s.fields.retracts == null;
}

/** The signature items of a checklist copy, id → meaning (contracts §108.4). */
export function signatureItemsOf(snapshot: unknown): Map<string, SignatureMeaning> {
  const out = new Map<string, SignatureMeaning>();
  if (typeof snapshot !== "object" || snapshot === null) return out;
  const items = (snapshot as { items?: unknown }).items;
  if (!Array.isArray(items)) return out;
  for (const raw of items) {
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Record<string, unknown>;
    if (item.kind !== "signature" || typeof item.id !== "string") continue;
    out.set(item.id, signatureMeaningOf(item));
  }
  return out;
}

/** The answer's slot: its item and, on a round, its asset (§62). */
function slotOf(fields: Readonly<Record<string, unknown>>): string {
  return `${String(fields.item_id)}|${typeof fields.asset_id === "string" ? fields.asset_id : ""}`;
}

/**
 * The slots of a work order's signature items that hold a live signature (a row with a
 * `blob_sha`, not retracted, not itself a retract).
 */
export function signedSlotsOf(
  workOrderId: string,
  signatures: ReadonlyMap<string, SignatureMeaning>,
  scan: StateScan,
): Set<string> {
  const out = new Set<string>();
  if (signatures.size === 0) return out;
  for (const s of scan("checklist_result")) {
    if (!liveRow(s) || s.fields.work_order_id !== workOrderId) continue;
    if (typeof s.fields.item_id !== "string" || !signatures.has(s.fields.item_id)) continue;
    if (s.fields.blob_sha == null) continue;
    out.add(slotOf(s.fields));
  }
  return out;
}

/** Whether the payload answers a signature item with a drawing (a signature answer). */
function isSignatureAnswer(
  payload: Payload,
  signatures: ReadonlyMap<string, SignatureMeaning>,
): boolean {
  return (
    typeof payload.item_id === "string" &&
    signatures.has(payload.item_id) &&
    typeof payload.blob_sha === "string"
  );
}

function workOrderOf(lookup: StateLookup, id: unknown) {
  if (typeof id !== "string") return undefined;
  const wo = lookup("work_order", id);
  return wo?.cls === "editable" ? wo : undefined;
}

/**
 * Why this change needs a reason (contracts §108.2), or null: the mode off, the server's own op,
 * a create, or a change that touches no finished record. Pure over state; the authority and the
 * device's dialog call it alike.
 */
export function changeReasonNeed(
  op: ReasonOp,
  lookup: StateLookup,
  scan: StateScan,
): ReasonNeed | null {
  if (op.actor_id === SYSTEM_ACTOR_ID) return null;
  if (op.kind === "create") return null;
  const entity = op.entity;
  if (entity !== "work_order" && entity !== "wo_status_transition") {
    if (!REASON_CHILD_ENTITIES.has(entity)) return null;
  }
  if (!electronicRecordsOnIn(scan)) return null;
  const p = op.payload;
  if (entity === "work_order") {
    if ((op.kind !== "update" && op.kind !== "delete") || typeof op.entity_id !== "string") {
      return null;
    }
    const wo = workOrderOf(lookup, op.entity_id);
    if (!wo || wo.fields.deleted_at != null) return null;
    const status = wo.fields.status ?? "open";
    if (!FINISHED.has(status)) return null;
    if (
      op.kind === "update" &&
      status === "done" &&
      p.status === "closed" &&
      Object.keys(p).every((k) => k.startsWith("_") || CLOSING_FIELDS.has(k))
    ) {
      return null;
    }
    return "locked";
  }
  if (entity === "wo_status_transition") {
    if (op.kind !== "append") return null;
    return FINISHED.has(p.from_status) && p.to_status !== "closed" ? "reopen" : null;
  }
  if (op.kind !== "append" && op.kind !== "retract") return null;
  const wo = workOrderOf(lookup, p.work_order_id);
  if (!wo) return null;
  if (FINISHED.has(wo.fields.status ?? "open")) {
    return firstQuickFixLabor(op, wo, scan) ? null : "locked";
  }
  if (entity !== "checklist_result") return null;
  const signatures = signatureItemsOf(wo.fields.checklist_snapshot);
  const signed = signedSlotsOf(wo.entity_id, signatures, scan);
  if (signed.size === 0) return null;
  // The next signature (a second signature item, «Reviewed by») is what a signed record expects.
  if (op.kind === "append" && isSignatureAnswer(p, signatures) && !signed.has(slotOf(p))) {
    return null;
  }
  return "signed";
}

/**
 * Contracts §166.4: a quick fix is born `done`, and the labour it records is part of that birth, so
 * the first `labor_entry` append of a quick fix, written by its assignee for the assignee, needs no
 * reason. It is the only waiver: a second row (or one after a retracted one), a row of another person
 * (whoever writes it; review of I.2b, 22.10), a retract and any other child of the work order still
 * need a reason as on any done work order.
 */
function firstQuickFixLabor(
  op: ReasonOp,
  wo: Extract<EntityState, { cls: "editable" }>,
  scan: StateScan,
): boolean {
  if (op.entity !== "labor_entry" || op.kind !== "append") return false;
  if (wo.fields.quick_fix !== true || wo.fields.assignee_id !== op.actor_id) return false;
  if (op.payload.person_id !== wo.fields.assignee_id) return false;
  for (const s of scan("labor_entry")) {
    if (s.cls === "row" && s.fields.work_order_id === wo.entity_id) return false;
  }
  return true;
}

/** Whether the change carries the reason its need asks for. */
export function hasChangeReason(need: ReasonNeed, payload: Payload): boolean {
  if (changeReasonText(payload[CHANGE_REASON_KEY]) !== null) return true;
  return need === "reopen" && changeReasonText(payload.reason) !== null;
}

/** Whether the authority would refuse the change `reason_required` (the device asks first). */
export function changeReasonMissing(op: ReasonOp, lookup: StateLookup, scan: StateScan): boolean {
  const need = changeReasonNeed(op, lookup, scan);
  return need !== null && !hasChangeReason(need, op.payload);
}

/** Contracts §108.3: a change of a finished record without a reason is refused. */
export const changeReasonInvariant: Invariant = ({ op, lookup, scan }) =>
  changeReasonMissing(op, lookup, scan) ? REASON_REQUIRED_TEXT : null;

/**
 * Why the authority refuses a signature answer in electronic records mode (contracts §108.4), or
 * null. Retracts and every other answer are not judged here (a retract of a signature needs a
 * reason, §108.2 c).
 */
export function signatureProofProblem(
  op: Pick<Op, "kind" | "payload" | "actor_id" | "hlc">,
  lookup: StateLookup,
  scan: StateScan,
): string | null {
  if (op.kind !== "append" || op.actor_id === SYSTEM_ACTOR_ID) return null;
  const p = op.payload;
  const wo = workOrderOf(lookup, p.work_order_id);
  if (!wo) return null;
  const signatures = signatureItemsOf(wo.fields.checklist_snapshot);
  if (!isSignatureAnswer(p, signatures)) return null;
  if (!electronicRecordsOnIn(scan)) return null;
  const proofId = p.proof_id;
  if (typeof proofId !== "string") return SIGNATURE_PASSWORD_REQUIRED_TEXT;
  const proof = lookup("signature_proof", proofId);
  if (!proof || !liveRow(proof)) return SIGNATURE_PASSWORD_REQUIRED_TEXT;
  const f = proof.fields;
  const assetOf = (v: unknown) => (typeof v === "string" ? v : null);
  if (
    f.person_id !== op.actor_id ||
    f.work_order_id !== wo.entity_id ||
    f.item_id !== p.item_id ||
    assetOf(f.asset_id) !== assetOf(p.asset_id) ||
    f.meaning !== signatures.get(String(p.item_id))
  ) {
    return SIGNATURE_PASSWORD_REQUIRED_TEXT;
  }
  const at = typeof f.at === "number" ? f.at : Number.NaN;
  let made: number;
  try {
    made = hlcPhysical(op.hlc);
  } catch {
    return SIGNATURE_PROOF_EXPIRED;
  }
  if (!(made <= at + SIGNATURE_PROOF_TTL_MS)) return SIGNATURE_PROOF_EXPIRED;
  for (const s of scan("checklist_result")) {
    if (liveRow(s) && s.fields.proof_id === proofId) return SIGNATURE_PROOF_USED;
  }
  return null;
}

/** Contracts §108.4: a signature in electronic records mode names a fresh, unused proof. */
export const signatureProofInvariant: Invariant = ({ op, lookup, scan }) =>
  signatureProofProblem(op, lookup, scan);

/**
 * The writes of one change with the reason stamped (contracts §108.10): `_reason` on every write
 * the rule asks it of, and the row's `reason` on a reopen transition that has none. Writes that
 * need nothing are returned as they are.
 */
export function withChangeReason<W extends { entity: string; kind: string; payload: Payload }>(
  writes: readonly W[],
  needs: ReadonlyArray<ReasonNeed | null>,
  reason: string,
): W[] {
  return writes.map((w, i) => {
    const need = needs[i] ?? null;
    if (need === null) return w;
    const payload: Payload = { ...w.payload, [CHANGE_REASON_KEY]: reason };
    if (need === "reopen" && changeReasonText(w.payload.reason) === null) payload.reason = reason;
    return { ...w, payload };
  });
}
