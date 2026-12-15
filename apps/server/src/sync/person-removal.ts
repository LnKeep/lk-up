// Removing a person ends what they hold on the server (contracts §127.4). The gate is
// `SyncRuntime.authenticate`, which refuses every session of a person who is not live — also after
// a recovery or a journal replay, and the moment the delete is in state. This rule is the durable
// clean-up and the audit, decided by the server and not by the page: on an accepted `person` op of
// kind `delete` — from today's web, an old phone, an emulated node or the system actor alike —
//
//   1. the phone and browser sessions of the person end (`session.revoked_at`);
//   2. their PIN sessions on stations end (the station stays, so does everyone else's session);
//   3. their API tokens are revoked for good (`ApiTokens.revoke`: row, node row, authority node) —
//      for a removed person only; a person who merely lost their last membership keeps the tokens
//      that stop and work again with a role (§115 decision 3);
//   4. their unused invites are deleted, and so are the unused invites they made for others; the
//      pair requests approved for them expire;
//   5. for a staff person, one audit row `person_removed` with the counts (who = the op's actor),
//      and one `api_token_revoked` row per token the rule revoked.
//
// What the person made for others and left running — API tokens for integration users, webhooks,
// contractor links — is not ended here: the Remove dialog lists it for the administrator to review
// (`person-minted.ts`) and the page revokes the tokens they leave checked.
//
// Nodes are neither revoked nor forgotten (decision 2): a node without a session can do nothing,
// and the device stays usable by the next person. Idempotent — a second delete ends nothing more
// and writes a row of zeros. Never called on recovery or a journal replay (the authority's
// `onAccepted` is silent there); muted while history is imported (`holdSideEffects`).

import type { SqliteDriver } from "@lkup/schema";
import type { AcceptedOp } from "@lkup/sync";
import type { AuditInput } from "./audit.ts";
import type { SessionRow } from "./auth.ts";

export interface PersonRemovalOptions {
  db: () => SqliteDriver;
  now: () => number;
  state: () => { get(entity: string, id: string): { cls: string; fields?: unknown } | undefined };
  /** `Stations.liveSessionsOf` / `Stations.revoke`. */
  stations: () => {
    liveSessionsOf(personId: string): SessionRow[];
    revoke(sessionId: string): void;
  };
  /** `ApiTokens.revoke`. */
  apiTokens: () => { revoke(nodeId: string, by: string): boolean };
  audit: (input: AuditInput) => void;
  log: (message: string) => void;
}

/** What one removal ended (the detail of the audit row). */
export interface PersonRemovalCounts {
  sessions_ended: number;
  station_sessions_ended: number;
  tokens_revoked: number;
  invites_deleted: number;
  /** Unused invites the person made for others (contracts §127.4). */
  invites_by_person: number;
}

export class PersonRemoval {
  private muted = false;

  constructor(private readonly opts: PersonRemovalOptions) {}

  mute(on: boolean): void {
    this.muted = on;
  }

  onAccepted(op: AcceptedOp): void {
    if (this.muted || op.entity !== "person" || op.kind !== "delete") return;
    try {
      this.remove(op);
    } catch (err) {
      // The op is committed either way, and the gate (`authenticate`) already refuses the person's
      // sessions; a failure here is logged, the clean-up repeats on the next delete op.
      this.opts.log(`person removal failed: ${String(err)}`);
    }
  }

  /** A person row that is not a contractor's (`kind` is set only for a link's person). */
  private isStaff(personId: string): boolean {
    const person = this.opts.state().get("person", personId);
    const fields = person?.cls === "editable" ? (person.fields as Record<string, unknown>) : null;
    return fields === null || fields.kind == null;
  }

  private remove(op: AcceptedOp): void {
    const personId = op.entity_id;
    const db = this.opts.db();
    const now = this.opts.now();
    const counts: PersonRemovalCounts = {
      sessions_ended: 0,
      station_sessions_ended: 0,
      tokens_revoked: 0,
      invites_deleted: 0,
      invites_by_person: 0,
    };
    // (1) phones and browsers
    counts.sessions_ended = db.run(
      "UPDATE session SET revoked_at = $now WHERE person_id = $p AND station_id IS NULL AND revoked_at IS NULL",
      { now, p: personId },
    ).changes;
    // (2) PIN sessions on stations: only the session ends
    const stations = this.opts.stations();
    for (const session of stations.liveSessionsOf(personId)) {
      stations.revoke(session.id);
      counts.station_sessions_ended++;
    }
    // (3) API tokens, for good — one audit row each, as the revoke route writes (a staff person's)
    const tokens = this.opts.apiTokens();
    const staff = this.isStaff(personId);
    for (const row of db.all<{ node_id: string }>(
      "SELECT node_id FROM api_token WHERE person_id = $p AND revoked_at IS NULL",
      { p: personId },
    )) {
      if (!tokens.revoke(row.node_id, op.actor_id)) continue;
      counts.tokens_revoked++;
      if (staff) {
        this.opts.audit({
          who: op.actor_id,
          what: "api_token_revoked",
          node: op.node_id,
          detail: { token_id: row.node_id, person_id: personId, via: "person_removed" },
        });
      }
    }
    // (4) invites nobody used: theirs, and the ones they made for others
    counts.invites_deleted = db.run("DELETE FROM invite WHERE person_id = $p AND used_at IS NULL", {
      p: personId,
    }).changes;
    counts.invites_by_person = db.run(
      "DELETE FROM invite WHERE created_by = $p AND used_at IS NULL",
      { p: personId },
    ).changes;
    // (4b) a pair request already approved for the person: its device's poll would open a session
    db.run(
      "UPDATE pair_request SET status = 'expired', expires_at = min(expires_at, $now) WHERE person_id = $p AND status IN ('pending', 'approved')",
      { now, p: personId },
    );
    // (5) the audit row, for a staff person (a contractor has none of the above to end)
    const person = this.opts.state().get("person", personId);
    const fields = person?.cls === "editable" ? (person.fields as Record<string, unknown>) : null;
    if (fields !== null && fields.kind != null) return;
    this.opts.audit({
      who: op.actor_id,
      what: "person_removed",
      node: op.node_id,
      detail: { person_id: personId, ...counts },
    });
  }
}
