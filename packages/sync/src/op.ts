// Operation format (plan 5.2). Matches the `ops` table defined by @lkup/schema:
// op_id, hlc, node_id, actor_id, entity, entity_id, kind, payload, schema_v, sig, and after the
// authority accepted it: epoch_id, server_seq, content_hash, result.

import { canonicalJson } from "./canonical.ts";
import { sha256Hex } from "./crypto.ts";

export const OP_KINDS = ["create", "update", "append", "retract", "delete"] as const;
export type OpKind = (typeof OP_KINDS)[number];

export function isOpKind(value: unknown): value is OpKind {
  return typeof value === "string" && (OP_KINDS as readonly string[]).includes(value);
}

export type Payload = Record<string, unknown>;

/**
 * Payload keys starting with `_` are op metadata (`_base` on the payload, `_counter` on assigned
 * values), never entity fields. `_extra` is the one exception: a real column of every synced
 * table (forward-compatible fields), so it is validated and stored like any other field.
 */
export function isMetaKey(key: string): boolean {
  return key.startsWith("_") && key !== "_extra";
}

/** The payload without op metadata: what the schema validates and the merge stores. */
export function entityFields(payload: Payload): Payload {
  const out: Payload = {};
  for (const [k, v] of Object.entries(payload)) if (!isMetaKey(k)) out[k] = v;
  return out;
}

export interface UnsignedOp {
  op_id: string;
  hlc: string;
  node_id: string;
  actor_id: string;
  entity: string;
  entity_id: string;
  kind: OpKind;
  payload: Payload;
  schema_v: number;
}

export interface Op extends UnsignedOp {
  /** Ed25519 signature by the node key over `canonicalizeOp(op)`, base64. Proves the author, not acceptance. */
  sig: string;
}

export interface OpResult {
  status: "accepted" | "rejected";
  reason?: string;
  /**
   * Server-assigned values, e.g. `{ number: "WO-0042", _counter: { name: "work_order", value: 42 } }`.
   * Keys not starting with `_` are merged into the entity as fields stamped with the op's own clock;
   * `_`-prefixed keys are bookkeeping for the authority (counters restored on recovery).
   */
  assigned?: Record<string, unknown>;
}

export interface AcceptedOp extends Op {
  epoch_id: string;
  server_seq: number;
  content_hash: string;
  result: OpResult;
}

export interface UnsignedReceipt {
  op_id: string;
  epoch_id: string;
  server_seq: number;
  content_hash: string;
  result: OpResult;
}

export interface Receipt extends UnsignedReceipt {
  /** Ed25519 signature by the instance key over `canonicalizeReceipt(receipt)`, base64. */
  sig: string;
}

/** Canonical form of an op: the nine signed fields, sorted keys, never `sig` or server fields. */
export function canonicalizeOp(op: UnsignedOp | Op): string {
  const unsigned: UnsignedOp = {
    op_id: op.op_id,
    hlc: op.hlc,
    node_id: op.node_id,
    actor_id: op.actor_id,
    entity: op.entity,
    entity_id: op.entity_id,
    kind: op.kind,
    payload: op.payload,
    schema_v: op.schema_v,
  };
  return canonicalJson(unsigned);
}

/** SHA-256 (hex) of the canonical op form. Stored as `content_hash`, covered by the receipt. */
export function contentHash(op: UnsignedOp | Op): Promise<string> {
  return sha256Hex(canonicalizeOp(op));
}

export function canonicalizeReceipt(receipt: UnsignedReceipt | Receipt): string {
  const unsigned: UnsignedReceipt = {
    op_id: receipt.op_id,
    epoch_id: receipt.epoch_id,
    server_seq: receipt.server_seq,
    content_hash: receipt.content_hash,
    result: receipt.result,
  };
  return canonicalJson(unsigned);
}

export function stripServerFields(op: AcceptedOp | Op): Op {
  return {
    op_id: op.op_id,
    hlc: op.hlc,
    node_id: op.node_id,
    actor_id: op.actor_id,
    entity: op.entity,
    entity_id: op.entity_id,
    kind: op.kind,
    payload: op.payload,
    schema_v: op.schema_v,
    sig: op.sig,
  };
}
