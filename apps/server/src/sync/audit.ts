// Server-only audit log (plan 5.5): who did what from which node and address. Written by the
// account, session and admin routes; read newest first by `GET /api/admin/audit`. Details never
// carry a secret: a login name, a reason code, a file name, a person id at most.
//
// The log lives in its own file, `audit.db` next to `lkup.db`: a restore swaps `lkup.db` for a
// snapshot, and the record of what happened before it (and of the restore itself) must survive
// the swap. The `audit` table inside `lkup.db` (migration 0004) is read once, when `audit.db` is
// first created, and never written again.

import { type SqliteDriver, ulid } from "@lkup/schema";
import { openDatabase } from "../db/open.ts";

export const AUDIT_FILE = "audit.db";

const AUDIT_DDL = [
  "CREATE TABLE IF NOT EXISTS audit (id TEXT PRIMARY KEY NOT NULL, at INTEGER NOT NULL, who TEXT, what TEXT NOT NULL, node TEXT, ip TEXT, detail TEXT)",
  "CREATE INDEX IF NOT EXISTS audit_at_idx ON audit (at)",
  "CREATE TABLE IF NOT EXISTS audit_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)",
] as const;

interface AuditRow {
  id: string;
  at: number;
  who: string | null;
  what: string;
  node: string | null;
  ip: string | null;
  detail: string | null;
}

/**
 * Opens (creating when needed) the audit file. The first time, every row of the legacy `audit`
 * table of `main` is copied over, so an existing install keeps its history.
 */
export async function openAuditLog(path: string, main: SqliteDriver): Promise<SqliteDriver> {
  const db = await openDatabase(path);
  for (const statement of AUDIT_DDL) db.exec(statement);
  const imported = db.get<{ value: string }>(
    "SELECT value FROM audit_meta WHERE key = 'imported_from_main'",
  );
  if (!imported) {
    const legacy = hasTable(main, "audit")
      ? main.all<AuditRow>("SELECT id, at, who, what, node, ip, detail FROM audit")
      : [];
    db.transaction(() => {
      for (const row of legacy) {
        db.run(
          "INSERT OR IGNORE INTO audit (id, at, who, what, node, ip, detail) VALUES ($id, $at, $who, $what, $node, $ip, $detail)",
          { ...row },
        );
      }
      db.run("INSERT INTO audit_meta (key, value) VALUES ('imported_from_main', $n)", {
        n: String(legacy.length),
      });
    });
  }
  return db;
}

function hasTable(db: SqliteDriver, name: string): boolean {
  return (
    db.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = $name",
      {
        name,
      },
    ) !== undefined
  );
}

export type AuditWhat =
  | "sign_in"
  | "sign_in_failed"
  | "sign_in_rate_limited"
  | "pair"
  | "pair_failed"
  | "pair_requested"
  | "pair_approved"
  | "pair_rejected"
  | "pair_cancelled"
  | "sign_out"
  | "session_revoked"
  | "password_set"
  | "password_cleared"
  // Contracts §65.1: "Forgot password?" asked (sent or not, the reason in the detail) and a
  // password set through the emailed link.
  | "password_reset_requested"
  | "password_reset"
  | "pin_set"
  | "pin_cleared"
  | "person_created"
  | "person_updated"
  | "plant_updated"
  | "work_order_created"
  | "request_reported"
  | "request_seen_too"
  | "invite_created"
  | "invite_deleted"
  | "node_revoked"
  | "node_forgotten"
  | "snapshot"
  | "export"
  | "restore"
  | "restore_failed"
  // Contracts §128.4: a restore that was cut off (a crash, a power cut) was undone at the next
  // start: the database from before it is back. The detail: snapshot, started_at, reason.
  | "restore_rolled_back"
  | "backup_target_set"
  | "backup_target_cleared"
  | "keys_exported"
  | "telegram_token_set"
  | "telegram_token_cleared"
  | "telegram_linked"
  | "telegram_unlinked"
  // Contracts §162.5: a link that names a group stopped receiving (once per link; `person_id`, `linked_at`).
  | "telegram_group_link_stopped"
  // Contracts §159.9: what the linked chat wrote to the bot, done as the person (`via: "telegram"`),
  // and a linked person's refusal (`reason`); never the text or the chat id.
  | "telegram_intake"
  | "telegram_intake_refused"
  | "email_settings_set"
  | "email_settings_cleared"
  | "email_test_sent"
  // Contracts §179.3: the administrator connected / disconnected the push relay (`host`, `key_id`;
  // never the key).
  | "push_relay_set"
  | "push_relay_cleared"
  | "addresses_set"
  // Contracts §50: restricted documents — opened, refused, created, edited, a new revision, the
  // access class changed, a grant added or revoked.
  | "document_opened"
  | "document_refused"
  | "document_created"
  | "document_updated"
  | "document_revision_added"
  | "document_access_set"
  | "document_grant_added"
  | "document_grant_revoked"
  // Contracts §55: a manager kept the device's time of a stop or took the server's.
  | "downtime_time_resolved"
  // Contracts §90: a device made a station (or moved to another site) and back; a PIN sign-in on
  // a station (who pressed: the person, on the station's node), a refused PIN, the PIN limit hit,
  // and a sign-out with its reason (button, idle, expired, replaced, pin_changed, station_removed).
  | "station_made"
  | "station_removed"
  | "station_sign_in"
  | "station_sign_in_failed"
  | "station_rate_limited"
  | "station_sign_out"
  // Contracts §91.3: a saved report's schedule made, changed or removed, and a copy sent now.
  | "report_schedule_created"
  | "report_schedule_updated"
  | "report_schedule_deleted"
  | "report_schedule_copy_sent"
  // Contracts §99.6: a contractor link made or revoked by a manager; its first view, each write
  // through it (refused ones with the reason), a token refused (unknown, revoked, expired) and a
  // rate limit hit (an address or a link).
  | "contractor_link_created"
  | "contractor_link_revoked"
  | "contractor_link_opened"
  | "contractor_link_used"
  | "contractor_link_refused"
  | "contractor_link_rate_limited"
  // Contracts §108.5: a signer's password confirmed for a signature (the proof's id in the
  // detail) or refused; never the password itself.
  | "esign_confirmed"
  | "esign_failed"
  // Contracts §107.4: a survey link mailed to an anonymous requester, its answer, a token refused
  // (unknown, answered, expired) and a rate limit hit (an address or a link).
  | "survey_link_created"
  | "survey_link_answered"
  | "survey_link_refused"
  | "survey_link_rate_limited"
  // Contracts §115.4–115.5: an API token made or revoked by an admin, a request refused for its
  // token (the reason in the detail, never the secret) and a rate limit hit (an address or a token).
  | "api_token_created"
  | "api_token_revoked"
  | "api_token_refused"
  | "api_rate_limited"
  // Contracts §116.11, §116.13: the administrators' webhooks — made, changed, deleted, paused (the
  // same kind when the server pauses one after its deliveries kept failing: no `who`, `reason:
  // "failing"`), resumed, a new secret, a test event, a delivery sent again. Details carry the
  // URL's origin only.
  | "webhook_created"
  | "webhook_updated"
  | "webhook_deleted"
  | "webhook_paused"
  | "webhook_resumed"
  | "webhook_secret_rotated"
  | "webhook_test_sent"
  | "webhook_redelivered"
  // Contracts §118.11: a custom role made or changed (its base and switches in the detail) or
  // removed, and a membership given a role (the built-in one or a custom role).
  | "custom_role_saved"
  | "custom_role_removed"
  | "role_assigned"
  // Contracts §119.17 e: a rule made, changed (switching on and off too: the fields in the detail),
  // deleted, and the caller's rules put in a new order.
  | "automation_created"
  | "automation_updated"
  | "automation_deleted"
  | "automation_reordered"
  // Contracts §119.14: a rule switched itself off (no `who`; the reason and the failures in the detail).
  | "automation_paused"
  // Contracts §121.11: the second factor — asked at a sign-in, set up, turned off, reset (by an
  // administrator or the CLI), a code refused, TOTP locked, a recovery code used, new recovery
  // codes, the policy changed. Details carry a login, a reason, a count — never a code or a secret.
  | "second_factor_asked"
  | "second_factor_enrolled"
  | "second_factor_removed"
  | "second_factor_reset"
  | "second_factor_failed"
  | "second_factor_locked"
  | "recovery_code_used"
  | "recovery_codes_made"
  // Contracts §121.10: a passkey added or removed, a registration refused (the reason code in the
  // detail, never a challenge, a key or a signature).
  | "passkey_added"
  | "passkey_removed"
  | "passkey_refused"
  | "second_factor_policy_set"
  // Contracts §121.6: a half session ended on a wrong code and the person was told (no code in the detail).
  | "second_factor_failed_notice"
  // Contracts §127.4: a person was removed — the sessions, station PIN sessions, API tokens and
  // unused invites that ended with them, counted (who = the administrator, node = their device).
  | "person_removed"
  // Contracts §120.11, §120.10: single sign-on — the provider saved, tested and deleted (field names,
  // never the secret or the CA), an identity linked (by email, by the person, created by the sign-in)
  // and unlinked, a flow refused after it started (the reason in the detail, never a code, state,
  // ticket or token), and the one row per route, address and window of a single sign-on limit.
  | "sso_provider_saved"
  | "sso_provider_tested"
  | "sso_provider_deleted"
  | "sso_linked"
  | "sso_unlinked"
  | "sso_sign_in_failed"
  | "sso_rate_limited"
  // Contracts §146.1: the LK On bridge — a device linked to an asset and a link revoked by an admin,
  // the first hello that binds a link to a device (device id and name in the detail), and a device
  // secret refused (the reason in the detail, never the secret; once per address per window).
  | "lk_device_created"
  | "lk_device_revoked"
  | "lk_device_bound"
  | "lk_device_refused"
  // Contracts §160.2: a wall board made for a site and revoked by an admin, and a board secret refused
  // (the reason in the detail, never the secret; once per address per window).
  | "board_created"
  | "board_revoked"
  | "board_refused";

export interface AuditEvent {
  id: string;
  at: number;
  who: string | null;
  what: AuditWhat | string;
  node: string | null;
  ip: string | null;
  detail: Record<string, unknown> | null;
}

export interface AuditInput {
  who?: string | null;
  what: AuditWhat;
  node?: string | null;
  ip?: string | null;
  detail?: Record<string, unknown> | null;
}

export const AUDIT_LIST_MAX = 1000;
export const AUDIT_LIST_DEFAULT = 200;

export function recordAudit(db: SqliteDriver, now: number, input: AuditInput): AuditEvent {
  const event: AuditEvent = {
    id: ulid(now),
    at: now,
    who: input.who ?? null,
    what: input.what,
    node: input.node ?? null,
    ip: input.ip ?? null,
    detail: input.detail ?? null,
  };
  db.run(
    "INSERT INTO audit (id, at, who, what, node, ip, detail) VALUES ($id, $at, $who, $what, $node, $ip, $detail)",
    { ...event, detail: event.detail === null ? null : JSON.stringify(event.detail) },
  );
  return event;
}

/** Newest first, at most `limit` (default 200, max 1000). */
export function listAudit(db: SqliteDriver, limit = AUDIT_LIST_DEFAULT): AuditEvent[] {
  const n = Math.max(1, Math.min(AUDIT_LIST_MAX, Math.floor(limit)));
  return db
    .all<Omit<AuditEvent, "detail"> & { detail: string | null }>(
      "SELECT * FROM audit ORDER BY at DESC, id DESC LIMIT $n",
      { n },
    )
    .map((row) => ({
      ...row,
      detail: row.detail === null ? null : (JSON.parse(row.detail) as Record<string, unknown>),
    }));
}

/**
 * Contracts §108.7: every event with `from ≤ at ≤ to` (either bound may be null: open), oldest
 * first — the audit trail export reads the whole period, never a page of it.
 */
export function auditBetween(
  db: SqliteDriver,
  from: number | null,
  to: number | null,
): AuditEvent[] {
  return db
    .all<Omit<AuditEvent, "detail"> & { detail: string | null }>(
      "SELECT * FROM audit WHERE at >= $from AND at <= $to ORDER BY at, id",
      { from: from ?? Number.MIN_SAFE_INTEGER, to: to ?? Number.MAX_SAFE_INTEGER },
    )
    .map((row) => ({
      ...row,
      detail: row.detail === null ? null : (JSON.parse(row.detail) as Record<string, unknown>),
    }));
}
