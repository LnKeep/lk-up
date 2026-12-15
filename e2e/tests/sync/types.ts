// HTTP shapes the stand drives, transcribed from docs/PHASE1_CONTRACTS.md §2 and
// packages/sync/README.md ("HTTP message shapes"). The sync bodies are the engine's own types;
// nothing here is invented — where the contract is silent, e2e/README.md lists the assumption.

import type {
  BootstrapResult,
  Op,
  PullResult,
  PushResult,
  RecoverPayload,
  RecoverReport,
} from "@lkup/sync";

export type NodeKind = "phone" | "browser" | "station";
export type SessionRole = "viewer" | "operator" | "technician" | "manager" | "admin";

// ----- errors -----

/** `{ error }` bodies: 400 invalid, 401 unauthorized, 403 node_revoked / invite_*, 404 not_found. */
export interface ErrorResponse {
  error: string;
}

/** `/sync/*` 409 bodies: `cursor_unknown` (bootstrap again) or `epoch_changed` (recover first). */
export interface SyncConflictResponse {
  code: "cursor_unknown" | "epoch_changed";
}

export type PairErrorCode = "invalid" | "invite_invalid" | "invite_used" | "invite_expired";

// ----- health (phase 0 contract + §2 additions) -----

export interface HealthResponse {
  version: string;
  schema_v: number;
  instance_id: string;
  epoch: string;
  fingerprint: string;
  mode: "authority" | "replica" | "cloud";
  seq_high?: number;
  journal_exported_seq?: number;
  journal_exported_at?: number | null;
  /** Part II (phase-1 tails): the retention floor and the oldest accepted client. */
  log_floor_seq?: number;
  min_client_version?: string;
}

// ----- pairing and sessions (§2.1) -----

export interface PairRequest {
  code: string;
  node: {
    node_id: string;
    /** Raw Ed25519 public key, base64 (`KeyPair.publicKeyB64`). */
    public_key: string;
    kind: NodeKind;
    label?: string;
  };
}

export interface PairResponse {
  token: string;
  person_id: string;
  role: SessionRole;
  site_ids: string[];
  node_id: string;
  instance_id: string;
  epoch: string;
  fingerprint: string;
}

export interface SessionResponse {
  person_id: string;
  role: SessionRole;
  site_ids: string[];
  node_id: string;
  epoch: string;
}

// ----- admin (§2.1) -----

export interface CreatePersonRequest {
  name: string;
  role: SessionRole;
  site_id?: string;
}

export interface CreatePersonResponse {
  person_id: string;
}

export interface CreateInviteRequest {
  person_id: string;
  expires_in_s?: number;
}

export interface CreateInviteResponse {
  code: string;
  expires_at: number;
}

/** One row of `GET /api/admin/nodes` (contracts §10). */
export interface AdminNode {
  node_id: string;
  person_id: string | null;
  kind: string;
  label: string | null;
  created_at: number;
  last_seen_at: number | null;
  last_unsynced: number | null;
  revoked_at: number | null;
  forgotten_at: number | null;
}

export interface NodesResponse {
  nodes: AdminNode[];
}

export interface ForgetNodeResponse {
  node_id: string;
  forgotten_at: number;
}

export interface JournalStatusResponse {
  exported_seq: number;
  exported_at: number | null;
  seq_high: number;
  lag_ops: number;
  /** The retention floor (contracts §11); absent on a server without it. */
  log_floor_seq?: number;
}

export interface SnapshotResponse {
  /** Path of the `VACUUM INTO` copy; passed back verbatim to restore. */
  file: string;
  seq_high: number;
  epoch: string;
}

export interface RestoreRequest {
  file: string;
  /** Replay `backups/journal/<old epoch>/*.jsonl` past the snapshot's seq_high. */
  journal: boolean;
}

export interface RestoreResponse {
  epoch: string;
  restored_from_epoch: string;
  restored_seq: number;
  /** Journal entries replayed (0 when `journal` was false). */
  replayed: number;
}

// ----- sync (README "HTTP message shapes") -----

export interface PushRequest {
  /** The epoch the client is in; omitted only by a node that never bootstrapped. */
  epoch?: string;
  ops: Op[];
}

export type PushResponse = PushResult;
export type PullResponse = PullResult;
export type BootstrapResponse = BootstrapResult;
export type RecoverRequest = RecoverPayload;
export type RecoverResponse = RecoverReport;

// ----- blobs (§2.2) -----

export interface BlobCompleteRequest {
  size: number;
  mime: string;
}

/** Chunk size of the resumable upload (plan 5.2). */
export const BLOB_CHUNK_BYTES = 4 * 1024 * 1024;
