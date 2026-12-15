// Contracts §128.1: what a restore keeps of the live access facts. Sessions, devices, invites,
// reset links and passwords are server-only tables inside `lkup.db` — not ops, so neither the
// journal nor a phone's `/sync/recover` brings them back, and the swap would take them from the
// snapshot: a device revoked after it would be live again, a signed-out session signed in, a used
// invite usable. `readAccessCarry` reads the live rows right before the file is closed;
// `applyAccessCarry` puts them into the restored file (the §121.13 pattern, pure over the driver).
// Contracts §146.7: and the revocations of the LK On device links, like those of the API tokens;
// §160.3: and those of the wall boards.

import type { SqliteDriver, SqlValue } from "@lkup/schema";

type Row = Record<string, SqlValue>;

/** Device kinds with a rule of their own: the server (§99.1 build), the signer (§99.1), API tokens (§115.1). */
const OWN_RULE_KINDS = ["server", "signer", "api_token"];

/** The per-person tables, in the order of the apply. */
const PERSON_TABLES = ["session", "invite", "password_reset", "person_secret"] as const;
type PersonTable = (typeof PERSON_TABLES)[number];

export interface AccessCarry {
  /** Ids of the people the live database has (`person` rows, removed ones included). */
  people: string[];
  /** Every `node` row except the server, the signer and the API tokens. */
  nodes: Row[];
  /** Every `station` row (contracts §128.1, review L1): a device made or un-made a station after the snapshot. */
  station: Row[];
  session: Row[];
  invite: Row[];
  password_reset: Row[];
  person_secret: Row[];
  /** `id, revoked_at, revoked_by` of every revoked `lk_device_link` row (contracts §146.7). */
  lk_device_revoked: Row[];
  /** `id, revoked_at, revoked_by` of every revoked `board_device` row (contracts §160.3). */
  board_revoked: Row[];
}

export function readAccessCarry(db: SqliteDriver): AccessCarry {
  const marks = OWN_RULE_KINDS.map((_, i) => `$k${i}`).join(", ");
  const params: Record<string, string> = {};
  OWN_RULE_KINDS.forEach((kind, i) => {
    params[`k${i}`] = kind;
  });
  return {
    people: db.all<{ id: string }>("SELECT id FROM person").map((r) => r.id),
    nodes: db.all<Row>(`SELECT * FROM node WHERE kind NOT IN (${marks})`, params),
    station: db.all<Row>("SELECT * FROM station"),
    session: db.all<Row>("SELECT * FROM session"),
    invite: db.all<Row>("SELECT * FROM invite"),
    password_reset: db.all<Row>("SELECT * FROM password_reset"),
    person_secret: db.all<Row>("SELECT * FROM person_secret"),
    lk_device_revoked: db.all<Row>(
      "SELECT id, revoked_at, revoked_by FROM lk_device_link WHERE revoked_at IS NOT NULL",
    ),
    board_revoked: db.all<Row>(
      "SELECT id, revoked_at, revoked_by FROM board_device WHERE revoked_at IS NOT NULL",
    ),
  };
}

function insertRow(db: SqliteDriver, table: string, row: Row): void {
  const columns = Object.keys(row);
  db.run(
    `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map((c) => `$${c}`).join(", ")})`,
    row,
  );
}

/**
 * One transaction, three steps (contracts §128.1). Returns how many people, devices and sessions
 * came from the live database. A revocation in either file wins; a node is never inserted without
 * a person (`build()` would read a null person as the system actor).
 */
export function applyAccessCarry(
  db: SqliteDriver,
  carry: AccessCarry,
  now: number,
): { people: number; nodes: number; sessions: number } {
  return db.transaction(() => {
    const has = (personId: unknown): boolean =>
      db.get("SELECT 1 AS x FROM person WHERE id = $p", { p: String(personId) }) !== undefined;
    let nodes = 0;
    const survived = new Set<string>();
    // (1) Devices, by id. Never a node with no person: `build()` reads null as the system actor.
    for (const row of carry.nodes) {
      if (row.person_id !== null && has(row.person_id)) {
        const columns = Object.keys(row);
        const set = columns
          .filter((c) => c !== "id")
          .map((c) =>
            c === "revoked_at" || c === "forgotten_at"
              ? `${c} = coalesce(excluded.${c}, node.${c})`
              : `${c} = excluded.${c}`,
          )
          .join(", ");
        db.run(
          `INSERT INTO node (${columns.join(", ")}) VALUES (${columns.map((c) => `$${c}`).join(", ")}) ON CONFLICT(id) DO UPDATE SET ${set}`,
          row,
        );
        nodes += 1;
        survived.add(String(row.id));
      } else if (row.person_id !== null) {
        // The device's person is not in the restored file: it pairs again. If the file knows the
        // device itself, it is ended there: a device is never left live against its own person.
        db.run("UPDATE node SET revoked_at = coalesce(revoked_at, $now) WHERE id = $id", {
          now,
          id: String(row.id),
        });
      }
    }
    // (1b) Stations, per device that survived (1): the live row (or the lack of one) replaces the
    // file's; a station of a site the restored file lacks is not inserted.
    for (const id of survived) db.run("DELETE FROM station WHERE node_id = $id", { id });
    for (const row of carry.station) {
      if (!survived.has(String(row.node_id))) continue;
      if (
        db.get("SELECT 1 AS x FROM site WHERE id = $id", { id: String(row.site_id) }) === undefined
      ) {
        continue;
      }
      insertRow(db, "station", row);
    }
    // (2) Per person the live database has and the restored file has: the live rows replace the
    // file's. Where the live database lacks the person (a new PC of the same instance) the file's
    // rows stay; live rows of a person the file lacks are dropped (the foreign keys).
    const people = carry.people.filter(has);
    for (const personId of people) {
      for (const table of PERSON_TABLES) {
        db.run(`DELETE FROM ${table} WHERE person_id = $p`, { p: personId });
      }
    }
    const kept = new Set(people);
    let sessions = 0;
    for (const table of PERSON_TABLES as readonly PersonTable[]) {
      for (const row of carry[table]) {
        if (!kept.has(String(row.person_id))) continue;
        if (
          table === "session" &&
          db.get("SELECT 1 AS x FROM node WHERE id = $id", { id: String(row.node_id) }) ===
            undefined
        ) {
          continue;
        }
        insertRow(db, table, row);
        if (table === "session") sessions += 1;
      }
    }
    // (2b) Contracts §146.7: a LK On device link revoked after the snapshot stays revoked (the §115.1
    // rule for API tokens). A link made after the snapshot is not in the file: that device gets 401.
    for (const row of carry.lk_device_revoked) {
      db.run(
        "UPDATE lk_device_link SET revoked_at = $at, revoked_by = $by WHERE id = $id AND revoked_at IS NULL",
        { id: String(row.id), at: Number(row.revoked_at), by: row.revoked_by ?? null },
      );
    }
    // (2c) Contracts §160.3: a wall board revoked after the snapshot stays revoked, the same rule. A board
    // made after it is not in the file: that screen gets 401 and the admin makes a new one.
    for (const row of carry.board_revoked) {
      db.run(
        "UPDATE board_device SET revoked_at = $at, revoked_by = $by WHERE id = $id AND revoked_at IS NULL",
        { id: String(row.id), at: Number(row.revoked_at), by: row.revoked_by ?? null },
      );
    }
    // (3) A session of a device that is ended is ended.
    db.run(
      "UPDATE session SET revoked_at = $now WHERE revoked_at IS NULL AND node_id IN (SELECT id FROM node WHERE revoked_at IS NOT NULL OR forgotten_at IS NOT NULL)",
      { now },
    );
    return { people: people.length, nodes, sessions };
  });
}
