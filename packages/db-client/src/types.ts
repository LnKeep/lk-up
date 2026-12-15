// The client database contract (phase 1 contracts §3): one small table set that holds everything a
// `ClientNode` keeps in memory, so the node can be rebuilt at start. Three backends implement it
// (wa-sqlite on OPFS, @capacitor-community/sqlite, better-sqlite3) plus an explicit in-memory
// fallback for browsers without OPFS and for jsdom tests. Queued blobs (§23) live here too.

import type { AttentionItem, EntityState, HeldOp, Op, Receipt } from "@lkup/sync";

export type ClientDbBackend = "opfs" | "capacitor" | "node" | "memory";

export type OutboxStatus = "pending" | "confirmed";

/** One row of `outbox`: a person's op, pending or confirmed (then with its receipt). */
export interface OutboxRow {
  actor_id: string;
  op_id: string;
  op: Op;
  status: OutboxStatus;
  receipt: Receipt | null;
}

/** One row of `attention`: a rejected op with its receipt and the person's decision so far. */
export interface AttentionRow {
  op_id: string;
  actor_id: string;
  item: AttentionItem;
}

/**
 * A queued blob without its bytes (contracts §23): a photo or document attached on this device
 * whose `attachment_link` op is already in the person's outbox and whose bytes wait for the server.
 */
export interface PendingBlobInfo {
  actor_id: string;
  /** SHA-256 of the bytes, lowercase hex: what `attachment_link.blob_sha` holds. */
  sha: string;
  mime: string;
  size: number;
  /** Unix ms of the attach. */
  created_at: number;
  /** Failed upload attempts so far. */
  attempts: number;
  /** Code or message of the last failed attempt. */
  last_error: string | null;
}

/** One `pending_blob` row with its bytes (sealed with the person's queue key at rest, §12). */
export interface PendingBlobRow extends PendingBlobInfo {
  bytes: Uint8Array;
}

/**
 * A write against the client database. `ClientDb.write` applies a list of them atomically, which
 * is how `PersistentClientNode` keeps the tables in step with one node mutation.
 */
export type ClientDbWrite =
  | { t: "meta"; key: string; value: string | null }
  | { t: "state"; state: EntityState }
  | { t: "state_del"; entity: string; entity_id: string }
  | { t: "replica_clear" }
  | { t: "held"; held: HeldOp }
  | { t: "held_del"; op_id: string }
  | { t: "held_del_entity"; entity: string; entity_id: string }
  | { t: "outbox"; row: OutboxRow }
  | { t: "outbox_del"; op_id: string }
  | { t: "outbox_del_pending"; actor_id: string }
  | { t: "attention"; row: AttentionRow }
  /** Contracts §127.5: every Needs attention row of one person goes (a removed person's). */
  | { t: "attention_del_actor"; actor_id: string }
  /** Queues a blob (§23); an existing row of the same person and hash is kept as it is. */
  | { t: "blob"; row: PendingBlobRow }
  /** A failed upload attempt of a queued blob: the new count and the error. */
  | {
      t: "blob_attempt";
      actor_id: string;
      sha: string;
      attempts: number;
      last_error: string | null;
    }
  /** The server has the blob: the row goes. */
  | { t: "blob_del"; actor_id: string; sha: string }
  /** "Discard" at sign-out: every queued blob of that person goes. */
  | { t: "blob_del_actor"; actor_id: string }
  /** Forget device (§10): every row of every table goes, only `meta.schema_version` stays. */
  | { t: "wipe" };

/**
 * Encryption at rest of the per-person queue (§12): `outbox.op`, `outbox.receipt` and
 * `attention.item` pass through it; `actorId` is the row's `actor_id` and binds the value to that
 * person (additional authenticated data). `aesGcmOutboxCipher` in `cipher.ts` is the implementation.
 */
export interface OutboxCipher {
  encrypt(actorId: string, plaintext: string): Promise<string>;
  decrypt(actorId: string, stored: string): Promise<string>;
  /**
   * The bytes of a queued blob (§23) into the same envelope, without a base64 detour. Optional:
   * without it the bytes go through `encrypt` as base64 text.
   */
  encryptBytes?(actorId: string, bytes: Uint8Array): Promise<string>;
  /** The inverse of `encryptBytes`; throws like `decrypt`. */
  decryptBytes?(actorId: string, stored: string): Promise<Uint8Array>;
}

export interface ClientDb {
  readonly backend: ClientDbBackend;
  /** False for the in-memory fallback: nothing survives a reload, and the UI must say so. */
  readonly persistent: boolean;
  /**
   * Rows the last read of `outbox` and `attention` could not decrypt (no key for that person, or
   * a tampered value) and that the server may not have: pending ops and Needs attention. They are
   * skipped with a warning, never deleted. A confirmed op that cannot be read is skipped too but
   * not counted here: the server holds it, and retention (§11) drops the row in time.
   */
  readonly unreadable: number;
  /**
   * Whether the device holds a value sealed for this person (outbox, Needs attention, a queued
   * blob). While it does, a missing key is never replaced by a new one (§12): the old key may only
   * be out of reach for now, and a new one would orphan those values for good.
   */
  hasSealedRows(actorId: string): Promise<boolean>;
  meta(key: string): Promise<string | null>;
  allMeta(): Promise<Map<string, string>>;
  /** Every replica record, in no particular order. */
  states(): Promise<EntityState[]>;
  /** Others' ops held with receipts, in insertion order. */
  held(): Promise<HeldOp[]>;
  /** Every person's outbox rows, in insertion order. */
  outbox(): Promise<OutboxRow[]>;
  /** Needs attention rows, in insertion order. */
  attention(): Promise<AttentionRow[]>;
  /** Every person's queued blobs without their bytes, in insertion order (§23). */
  pendingBlobs(): Promise<PendingBlobInfo[]>;
  /**
   * The bytes of one queued blob, or null when there is no such row. Throws (`CipherError`) when
   * the row cannot be decrypted: no key for that person on this device, or a tampered value.
   */
  pendingBlobBytes(actorId: string, sha: string): Promise<Uint8Array | null>;
  /** Applies the writes in order, all or nothing. */
  write(writes: readonly ClientDbWrite[]): Promise<void>;
  close(): Promise<void>;
}

export type SqlValue = string | number | null;
export type SqlParams = readonly SqlValue[];

/** The asynchronous SQLite surface the SQL-backed `ClientDb` needs from a backend. */
export interface AsyncSqlite {
  /** One or more statements without parameters (DDL, PRAGMA). */
  exec(sql: string): Promise<void>;
  /** One statement without a result. */
  run(sql: string, params?: SqlParams): Promise<void>;
  /** One query; every row as an object keyed by column name. */
  all<T = Record<string, unknown>>(sql: string, params?: SqlParams): Promise<T[]>;
  /** Several statements in one transaction. */
  batch(statements: ReadonlyArray<{ sql: string; params?: SqlParams }>): Promise<void>;
  close(): Promise<void>;
}
