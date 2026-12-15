// Seen times (contracts §55, decision 6): `downtime_seen` (server-only, migration 0019) keeps
// the server clock when the authority accepted a stop's create and the op that first gave it an
// end. Written from the authority's `onAccepted` — never for a replay or a recovery, so a restored
// plant has no seen times and no time conflicts — and muted while the demo plant is imported
// (`holdSideEffects`). A reopened stop loses its seen end and gets a new one when it ends again.

import { lkMetaOf } from "@lkup/lk-contract";
import { type SeenTimes, type SqliteDriver, SYSTEM_ACTOR_ID } from "@lkup/schema";
import type { AcceptedOp, ClockSource, EntityState } from "@lkup/sync";

/** One row of `downtime_seen`, `resolved` parsed. */
export interface SeenRow extends SeenTimes {
  event_id: string;
  resolved: NonNullable<SeenTimes["resolved"]> | null;
}

interface RawSeenRow {
  event_id: string;
  started_seen_at: number | null;
  ended_seen_at: number | null;
  resolved: string | null;
}

function parseResolved(raw: string | null): SeenRow["resolved"] {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" ? (value as SeenRow["resolved"]) : null;
  } catch {
    return null;
  }
}

export function seenOf(db: SqliteDriver, eventId: string): SeenRow | undefined {
  const row = db.get<RawSeenRow>("SELECT * FROM downtime_seen WHERE event_id = $id", {
    id: eventId,
  });
  return row ? { ...row, resolved: parseResolved(row.resolved) } : undefined;
}

export function allSeen(db: SqliteDriver): Map<string, SeenRow> {
  const out = new Map<string, SeenRow>();
  for (const row of db.all<RawSeenRow>("SELECT * FROM downtime_seen")) {
    out.set(row.event_id, { ...row, resolved: parseResolved(row.resolved) });
  }
  return out;
}

export function writeResolved(
  db: SqliteDriver,
  eventId: string,
  resolved: SeenRow["resolved"],
): void {
  db.run("UPDATE downtime_seen SET resolved = $resolved WHERE event_id = $id", {
    id: eventId,
    resolved: resolved ? JSON.stringify(resolved) : null,
  });
}

export interface DowntimeSeenOptions {
  db: () => SqliteDriver;
  state: () => { get(entity: string, id: string): EntityState | undefined };
  clock: ClockSource;
  log?: (message: string) => void;
}

/**
 * Records when the server saw a stop start and end, from the authority's `onAccepted` (never
 * called for replays or recovery). `mute(true)` while a bulk import of history runs.
 */
export class DowntimeSeen {
  private muted = false;

  constructor(private readonly opts: DowntimeSeenOptions) {}

  mute(on: boolean): void {
    this.muted = on;
  }

  onAccepted(op: AcceptedOp): void {
    if (this.muted || op.entity !== "downtime_event") return;
    if (op.kind !== "create" && op.kind !== "update") return;
    // Contracts §146.6: a stop the LK On bridge made or ended carries the device's own time, and the
    // batch's clock check stands in for the receipt time — a stop delivered after an outage is no
    // time difference. Only the system actor's ops count, as for `_rule` (§119.16).
    if (op.actor_id === SYSTEM_ACTOR_ID && lkMetaOf(op.payload) !== null) return;
    try {
      const state = this.opts.state().get("downtime_event", op.entity_id);
      if (state?.cls !== "editable") return;
      const db = this.opts.db();
      const now = this.opts.clock.now();
      const ended = typeof state.fields.ended_at === "number";
      const row = seenOf(db, op.entity_id);
      if (op.kind === "create") {
        if (row) return;
        db.run(
          "INSERT INTO downtime_seen (event_id, started_seen_at, ended_seen_at, resolved) VALUES ($id, $now, $ended, NULL)",
          { id: op.entity_id, now, ended: ended ? now : null },
        );
        return;
      }
      // A stop the server never saw created (older than this version, restored) has none.
      if (!row) return;
      if (ended && row.ended_seen_at === null) {
        db.run("UPDATE downtime_seen SET ended_seen_at = $now WHERE event_id = $id", {
          id: op.entity_id,
          now,
        });
      } else if (!ended && row.ended_seen_at !== null) {
        // Reopened: the server counts it again, and sees the next end afresh.
        db.run("UPDATE downtime_seen SET ended_seen_at = NULL WHERE event_id = $id", {
          id: op.entity_id,
        });
      }
    } catch (err) {
      this.opts.log?.(`downtime seen times failed: ${String(err)}`);
    }
  }
}
