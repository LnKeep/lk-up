// `Idempotency-Key` of the REST API v1 (contracts §115.9): a retried POST or PATCH is one record.
// The key is scoped to the token's node; its row holds the request's hash and, once the outcome is
// fixed, the status and the record (or the refusal's body). The ops of a keyed request get ids
// DERIVED from the node, the key and the row's creation time, so a request that ran again after a
// crash between the push and the row update finds the authority's original receipt instead of
// writing a second record.

import { createHash } from "node:crypto";
import type { SqliteDriver } from "@lkup/schema";
import { canonicalJson, derivedUlidOf } from "@lkup/sync";

/** Rows older than this are deleted (and a key used after that is a new request). */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
/** The prune runs on a write, at most this often. */
export const IDEMPOTENCY_PRUNE_MS = 10 * 60 * 1000;
/** The stored body of a refusal, at most this many bytes. */
export const IDEMPOTENCY_BODY_MAX = 4096;
export const IDEMPOTENCY_KEY_MAX = 200;

export interface IdempotencyRow {
  node_id: string;
  key: string;
  request_hash: string;
  created_at: number;
  status_code: number | null;
  entity: string | null;
  entity_id: string | null;
  body: string | null;
  /** The planned writes (JSON, see `StoredPlan`) while the request has no outcome; null after. */
  plan: string | null;
}

/** 1–200 visible ASCII characters (no space, no control characters). */
export function isIdempotencyKey(value: string): boolean {
  return value.length >= 1 && value.length <= IDEMPOTENCY_KEY_MAX && /^[\x21-\x7e]+$/.test(value);
}

/** sha256 hex of `"<METHOD> <path>\n" + canonicalJson(body)`: what «the same request» means. */
export function requestHash(method: string, path: string, body: unknown): string {
  return createHash("sha256")
    .update(`${method} ${path}\n${canonicalJson(body)}`, "utf8")
    .digest("hex");
}

/** One planned write as it is stored: an unsigned op (the node and the actor are the token's). */
export interface StoredWrite {
  op_id: string;
  entity: string;
  entity_id: string;
  kind: "create" | "update" | "append" | "retract" | "delete";
  payload: Record<string, unknown>;
}

/** What a row keeps of its request while it has no outcome: the writes and the answer's shape. */
export interface StoredPlan {
  /** The record the answer is about. */
  id: string;
  status: 200 | 201;
  writes: StoredWrite[];
}

/** The text the row's `plan` column holds. */
export function storePlan(plan: StoredPlan): string {
  return JSON.stringify(plan);
}

/**
 * A stored plan back, or null for anything that is not one. Both runs push what this returns —
 * the first run too, through `normalizePlan` — so a re-run signs the same content.
 */
export function loadPlan(text: string | null): StoredPlan | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const v = value as Partial<StoredPlan>;
  if (typeof v.id !== "string" || (v.status !== 200 && v.status !== 201)) return null;
  if (!Array.isArray(v.writes) || v.writes.length === 0) return null;
  for (const w of v.writes) {
    if (typeof w !== "object" || w === null) return null;
    const x = w as Partial<StoredWrite>;
    if (
      typeof x.op_id !== "string" ||
      typeof x.entity !== "string" ||
      typeof x.entity_id !== "string" ||
      typeof x.kind !== "string" ||
      typeof x.payload !== "object" ||
      x.payload === null ||
      Array.isArray(x.payload)
    ) {
      return null;
    }
  }
  return v as StoredPlan;
}

/** The plan as the row will hold it (JSON drops `undefined`): what the first run pushes too. */
export function normalizePlan(plan: StoredPlan): StoredPlan {
  return JSON.parse(storePlan(plan)) as StoredPlan;
}

/** The ids of the i-th write of a keyed request (contracts §115.9). */
export interface DerivedIds {
  /** `derivedUlidOf(T, sha256("api|<node>|<key>|op|<i>"))`. */
  op(i: number): string;
  /** `derivedUlidOf(T, sha256("api|<node>|<key>|id|<i>"))` — for a write that creates or appends. */
  id(i: number): string;
}

/** `T` is the row's `created_at`. */
export function derivedIds(nodeId: string, key: string, createdAt: number): DerivedIds {
  const derive = (what: "op" | "id", i: number): string =>
    derivedUlidOf(
      createdAt,
      createHash("sha256").update(`api|${nodeId}|${key}|${what}|${i}`, "utf8").digest(),
    );
  return { op: (i) => derive("op", i), id: (i) => derive("id", i) };
}

/** The rows of `api_idempotency`, the prune and the set of requests running now. */
export class IdempotencyStore {
  private readonly db: () => SqliteDriver;
  private readonly running = new Set<string>();
  private lastPrune = 0;

  constructor(db: () => SqliteDriver) {
    this.db = db;
  }

  private static id(nodeId: string, key: string): string {
    return `${nodeId}\u0000${key}`;
  }

  /**
   * The row of a key, or undefined. A row past its 24 hours is as good as gone: it is deleted
   * here, so «a key used after that is a new request» holds before the next prune too — unless
   * its request is running right now (a re-run that began before the edge): that row stays until
   * the request has fixed its outcome.
   */
  lookup(nodeId: string, key: string, now: number): IdempotencyRow | undefined {
    const db = this.db();
    const row = db.get<IdempotencyRow>(
      "SELECT * FROM api_idempotency WHERE node_id = $node AND key = $key",
      { node: nodeId, key },
    );
    if (row && row.created_at <= now - IDEMPOTENCY_TTL_MS && !this.isRunning(nodeId, key)) {
      db.run("DELETE FROM api_idempotency WHERE node_id = $node AND key = $key", {
        node: nodeId,
        key,
      });
      return undefined;
    }
    return row;
  }

  /**
   * Inserts the row of a request about to be signed, with its plan (`storePlan`); false when the
   * key is taken (a race).
   */
  insert(nodeId: string, key: string, hash: string, createdAt: number, plan: string): boolean {
    try {
      this.db().run(
        `INSERT INTO api_idempotency (node_id, key, request_hash, created_at, plan)
         VALUES ($node, $key, $hash, $at, $plan)`,
        { node: nodeId, key, hash, at: createdAt, plan },
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Fixes the outcome of a key: the status, and the record or the refusal's body. The plan is no
   * longer needed (nothing runs again) and goes.
   */
  finish(
    nodeId: string,
    key: string,
    outcome: { status: number; entity?: string; entityId?: string; body?: string },
  ): void {
    this.db().run(
      `UPDATE api_idempotency SET status_code = $status, entity = $entity, entity_id = $entityId,
         body = $body, plan = NULL WHERE node_id = $node AND key = $key`,
      {
        node: nodeId,
        key,
        status: outcome.status,
        entity: outcome.entity ?? null,
        entityId: outcome.entityId ?? null,
        body: outcome.body ?? null,
      },
    );
  }

  /** True while a request with this key is running in this process. */
  isRunning(nodeId: string, key: string): boolean {
    return this.running.has(IdempotencyStore.id(nodeId, key));
  }

  start(nodeId: string, key: string): void {
    this.running.add(IdempotencyStore.id(nodeId, key));
  }

  stop(nodeId: string, key: string): void {
    this.running.delete(IdempotencyStore.id(nodeId, key));
  }

  /**
   * Deletes the rows past 24 hours, on a write, at most every 10 minutes — never the row of a
   * request that is running now: it would lose its outcome, and the next retry would make a second
   * record (review of §115, finding 8).
   */
  prune(now: number): void {
    if (this.lastPrune !== 0 && now - this.lastPrune < IDEMPOTENCY_PRUNE_MS) return;
    this.lastPrune = now;
    const params: Record<string, string | number> = { before: now - IDEMPOTENCY_TTL_MS };
    const keep: string[] = [];
    let i = 0;
    for (const running of this.running) {
      const [node, key] = running.split("\u0000");
      params[`n${i}`] = node ?? "";
      params[`k${i}`] = key ?? "";
      keep.push(`(node_id = $n${i} AND key = $k${i})`);
      i += 1;
    }
    this.db().run(
      `DELETE FROM api_idempotency WHERE created_at <= $before${
        keep.length > 0 ? ` AND NOT (${keep.join(" OR ")})` : ""
      }`,
      params,
    );
  }
}
