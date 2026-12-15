// Invites, nodes and sessions (plan 5.5, 5.8; contracts §2.1). All server-only tables. Codes and
// tokens are stored hashed (sha256 hex); the plain values exist only in the response that hands
// them out. Sessions are bearer tokens, never cookies (the app is cross-origin).

import { type SqliteDriver, ulid } from "@lkup/schema";
import { bytesToBase64, sha256Hex } from "@lkup/sync";

/** RFC 4648 base32 alphabet, upper case: unambiguous to read out loud and type on a phone. */
export const INVITE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const INVITE_LENGTH = 8;
/** Personal sessions slide for 30 days (plan 5.5). */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** `last_seen_at` / `expires_at` are rewritten at most once a minute per session. */
export const SESSION_TOUCH_MS = 60_000;
/** `node.last_seen_at` / `last_unsynced` are rewritten at most once a minute unless the count changed. */
export const NODE_TOUCH_MS = 60_000;
/** Default life of an invite created by an admin. */
export const INVITE_TTL_MS = 24 * 60 * 60 * 1000;
/** Life of the first-run invite: the owner may find the code days later. */
export const FIRST_INVITE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_INVITE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function generateInviteCode(): string {
  const bytes = new Uint8Array(INVITE_LENGTH);
  crypto.getRandomValues(bytes);
  let code = "";
  for (const b of bytes) code += INVITE_ALPHABET[b % 32];
  return formatInviteCode(code);
}

export function formatInviteCode(normalized: string): string {
  return `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
}

/** Upper case, dashes and spaces removed; null when it is not an 8-character base32 code. */
export function normalizeInviteCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.toUpperCase().replace(/[-\s]/g, "");
  if (code.length !== INVITE_LENGTH) return null;
  for (const ch of code) if (!INVITE_ALPHABET.includes(ch)) return null;
  return code;
}

export function inviteCodeHash(normalized: string): Promise<string> {
  return sha256Hex(`invite:${normalized}`);
}

export interface InviteRow {
  code_hash: string;
  person_id: string;
  /** Who made the invite (contracts §127.4); null for the first-run one and for rows from before. */
  created_by: string | null;
  created_at: number;
  expires_at: number;
  used_at: number | null;
  used_by_node: string | null;
}

export function insertInvite(
  db: SqliteDriver,
  row: {
    code_hash: string;
    person_id: string;
    created_by?: string | null;
    created_at: number;
    expires_at: number;
  },
): void {
  db.run(
    "INSERT INTO invite (code_hash, person_id, created_by, created_at, expires_at) VALUES ($code_hash, $person_id, $created_by, $created_at, $expires_at)",
    { ...row, created_by: row.created_by ?? null },
  );
}

export function getInvite(db: SqliteDriver, codeHash: string): InviteRow | undefined {
  return db.get<InviteRow>("SELECT * FROM invite WHERE code_hash = $h", { h: codeHash });
}

export type InviteError = "invite_invalid" | "invite_used" | "invite_expired";

export function checkInvite(
  invite: InviteRow | undefined,
  now: number,
): { ok: true; invite: InviteRow } | { ok: false; error: InviteError } {
  if (!invite) return { ok: false, error: "invite_invalid" };
  if (invite.used_at !== null) return { ok: false, error: "invite_used" };
  if (invite.expires_at <= now) return { ok: false, error: "invite_expired" };
  return { ok: true, invite };
}

export function markInviteUsed(
  db: SqliteDriver,
  codeHash: string,
  nodeId: string,
  now: number,
): void {
  db.run("UPDATE invite SET used_at = $now, used_by_node = $node WHERE code_hash = $h", {
    now,
    node: nodeId,
    h: codeHash,
  });
}

// ----- nodes -----

export interface NodeRow {
  id: string;
  person_id: string | null;
  kind: string;
  public_key: string;
  label: string | null;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
  /** "Forget device" (contracts §10): the node must wipe and pair again with a fresh identity. */
  forgotten_at: number | null;
  /** Pending ops the device reported with `X-Lkup-Unsynced` on its last push or pull. */
  last_unsynced: number | null;
}

export function getNodeRow(db: SqliteDriver, nodeId: string): NodeRow | undefined {
  return db.get<NodeRow>("SELECT * FROM node WHERE id = $id", { id: nodeId });
}

export function allNodeRows(db: SqliteDriver): NodeRow[] {
  return db.all<NodeRow>("SELECT * FROM node ORDER BY created_at, id");
}

export function insertNodeRow(
  db: SqliteDriver,
  row: {
    id: string;
    person_id: string | null;
    kind: string;
    public_key: string;
    label: string | null;
    created_at: number;
  },
): void {
  db.run(
    "INSERT INTO node (id, person_id, kind, public_key, label, created_at) VALUES ($id, $person_id, $kind, $public_key, $label, $created_at)",
    row,
  );
}

export function bindNodeRow(
  db: SqliteDriver,
  nodeId: string,
  personId: string,
  label: string | null,
  now: number,
): void {
  db.run(
    "UPDATE node SET person_id = $person, label = coalesce($label, label), last_seen_at = $now WHERE id = $id",
    { person: personId, label, now, id: nodeId },
  );
}

/** The contact report (contracts §10); a null `unsynced` keeps the last reported count. */
export function touchNodeRow(
  db: SqliteDriver,
  nodeId: string,
  now: number,
  unsynced: number | null,
): void {
  db.run(
    "UPDATE node SET last_seen_at = $now, last_unsynced = coalesce($unsynced, last_unsynced) WHERE id = $id",
    { now, unsynced, id: nodeId },
  );
}

/**
 * Forget device (plan 5.5, contracts §10): the node is forgotten and revoked (both timestamps
 * keep their first value, so the call is idempotent) and its sessions are revoked.
 */
export function forgetNodeRow(db: SqliteDriver, nodeId: string, now: number): void {
  db.run(
    "UPDATE node SET forgotten_at = coalesce(forgotten_at, $now), revoked_at = coalesce(revoked_at, $now) WHERE id = $id",
    { now, id: nodeId },
  );
  db.run("UPDATE session SET revoked_at = $now WHERE node_id = $id AND revoked_at IS NULL", {
    now,
    id: nodeId,
  });
}

/** Id of a forgotten node that carries this public key, if any: the key must not come back. */
export function forgottenNodeByKey(db: SqliteDriver, publicKey: string): string | undefined {
  return db.get<{ id: string }>(
    "SELECT id FROM node WHERE public_key = $pk AND forgotten_at IS NOT NULL LIMIT 1",
    { pk: publicKey },
  )?.id;
}

export function revokeNodeRow(db: SqliteDriver, nodeId: string, now: number): boolean {
  const res = db.run("UPDATE node SET revoked_at = $now WHERE id = $id AND revoked_at IS NULL", {
    now,
    id: nodeId,
  });
  db.run("UPDATE session SET revoked_at = $now WHERE node_id = $id AND revoked_at IS NULL", {
    now,
    id: nodeId,
  });
  return res.changes > 0;
}

// ----- sessions -----

export function generateSessionToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function sessionTokenHash(token: string): Promise<string> {
  return sha256Hex(`session:${token}`);
}

export interface SessionRow {
  id: string;
  token_hash: string;
  person_id: string;
  role: string;
  node_id: string;
  station_id: string | null;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  revoked_at: number | null;
  /**
   * Contracts §120.9: the end of a session that does not slide (an SSO provider's `session_days`);
   * null = the sliding 30 days. Invariant: when set, `expires_at <= hard_expires_at` always (the
   * insert and the touch both cap it), so every `expires_at > now` test of the server honours the
   * hard end too. Absent on a row an older code built in memory (a station's).
   */
  hard_expires_at?: number | null;
}

export function insertSession(
  db: SqliteDriver,
  row: {
    token_hash: string;
    person_id: string;
    role: string;
    node_id: string;
    now: number;
    /** Contracts §120.9: an absolute end (epoch ms); the sliding expiry never goes past it. */
    hardExpiresAt?: number | null;
  },
): SessionRow {
  const hard = row.hardExpiresAt ?? null;
  const session: SessionRow = {
    id: ulid(row.now),
    token_hash: row.token_hash,
    person_id: row.person_id,
    role: row.role,
    node_id: row.node_id,
    station_id: null,
    created_at: row.now,
    last_seen_at: row.now,
    expires_at: slidingEnd(row.now, hard),
    revoked_at: null,
    hard_expires_at: hard,
  };
  db.run(
    "INSERT INTO session (id, token_hash, person_id, role, node_id, station_id, created_at, last_seen_at, expires_at, revoked_at, hard_expires_at) VALUES ($id, $token_hash, $person_id, $role, $node_id, $station_id, $created_at, $last_seen_at, $expires_at, $revoked_at, $hard_expires_at)",
    { ...session },
  );
  return session;
}

/** The sliding expiry from `now`, never past the hard end (contracts §120.9). */
function slidingEnd(now: number, hard: number | null | undefined): number {
  const sliding = now + SESSION_TTL_MS;
  return hard == null ? sliding : Math.min(sliding, hard);
}

/** The session row for a token hash, live or not. */
export function getSessionByHash(db: SqliteDriver, tokenHash: string): SessionRow | undefined {
  return db.get<SessionRow>("SELECT * FROM session WHERE token_hash = $h", { h: tokenHash });
}

/** Contracts §120.9: not revoked, not past the sliding expiry and not past the hard end (`now < hard_expires_at`). */
export function isSessionLive(row: SessionRow, now: number): boolean {
  return (
    row.revoked_at === null &&
    row.expires_at > now &&
    (row.hard_expires_at == null || now < row.hard_expires_at)
  );
}

/**
 * Slides the expiry window (at most once a minute per session). Contracts §120.9: never past the
 * session's hard end, and a session that reached it is not touched at all (it is dead; a touch
 * must not look like life).
 */
export function touchSession(db: SqliteDriver, row: SessionRow, now: number): void {
  if (now - row.last_seen_at < SESSION_TOUCH_MS) return;
  if (row.hard_expires_at != null && now >= row.hard_expires_at) return;
  row.last_seen_at = now;
  row.expires_at = slidingEnd(now, row.hard_expires_at);
  db.run("UPDATE session SET last_seen_at = $now, expires_at = $exp WHERE id = $id", {
    now,
    exp: row.expires_at,
    id: row.id,
  });
}

export function revokeSession(db: SqliteDriver, sessionId: string, now: number): void {
  db.run("UPDATE session SET revoked_at = $now WHERE id = $id AND revoked_at IS NULL", {
    now,
    id: sessionId,
  });
}

/**
 * Ends every live session of a person (`revoked_at`) and returns how many: what a password reset
 * by email does (contracts §65.1), what an administrator's reset of a second factor does by default
 * and what the lost-phone path does once the new authenticator is confirmed (contracts §121.5,
 * §121.8). Call it before opening the session that is to stay — or name that session as
 * `exceptSessionId` (a replace from Sign-in security proven with a recovery code, review2 N6).
 */
export function revokeSessionsOf(
  db: SqliteDriver,
  personId: string,
  now: number,
  exceptSessionId?: string,
): number {
  return db.run(
    "UPDATE session SET revoked_at = $now WHERE person_id = $person AND revoked_at IS NULL AND id IS NOT $except",
    { now, person: personId, except: exceptSessionId ?? null },
  ).changes;
}
