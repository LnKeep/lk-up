// The client database schema (phase 1 contracts §3). Versioned in `meta.schema_version`; a new
// version appends a migration to `MIGRATIONS` and bumps `SCHEMA_VERSION`.

import type { AsyncSqlite } from "./types.ts";

export const SCHEMA_VERSION = 2;
export const META_SCHEMA_KEY = "schema_version";

/** Migration `i` brings the database from version `i` to `i + 1`. */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS replica_state (
    entity    TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    state     TEXT NOT NULL,
    PRIMARY KEY (entity, entity_id)
  );
  CREATE TABLE IF NOT EXISTS replica_held (
    op_id     TEXT PRIMARY KEY,
    entity    TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    held      TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS replica_held_entity ON replica_held (entity, entity_id);
  CREATE TABLE IF NOT EXISTS outbox (
    op_id    TEXT PRIMARY KEY,
    actor_id TEXT NOT NULL,
    op       TEXT NOT NULL,
    status   TEXT NOT NULL CHECK (status IN ('pending', 'confirmed')),
    receipt  TEXT
  );
  CREATE INDEX IF NOT EXISTS outbox_actor ON outbox (actor_id, status);
  CREATE TABLE IF NOT EXISTS attention (
    op_id    TEXT PRIMARY KEY,
    actor_id TEXT NOT NULL,
    item     TEXT NOT NULL
  );
  `,
  // 1 → 2 (contracts §23): the blob queue. `bytes` is base64, or the `enc:v1:` envelope of the
  // person's queue key when the database has a cipher (§12); one row per person and hash.
  `
  CREATE TABLE IF NOT EXISTS pending_blob (
    actor_id   TEXT NOT NULL,
    sha        TEXT NOT NULL,
    mime       TEXT NOT NULL,
    size       INTEGER NOT NULL,
    bytes      TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    PRIMARY KEY (actor_id, sha)
  );
  `,
];

/** Creates the tables on a fresh database and runs pending migrations on an existing one. */
export async function migrate(sql: AsyncSqlite): Promise<void> {
  await sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const rows = await sql.all<{ value: string }>("SELECT value FROM meta WHERE key = ?", [
    META_SCHEMA_KEY,
  ]);
  let version = rows[0] ? Number(rows[0].value) : 0;
  if (!Number.isInteger(version) || version < 0) version = 0;
  if (version > SCHEMA_VERSION) {
    throw new Error(
      `client database schema ${version} is newer than this app supports (${SCHEMA_VERSION})`,
    );
  }
  for (let v = version; v < SCHEMA_VERSION; v++) {
    const step = MIGRATIONS[v];
    if (step === undefined) throw new Error(`missing client database migration ${v}`);
    await sql.exec(step);
    await sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [
      META_SCHEMA_KEY,
      String(v + 1),
    ]);
  }
}
