// `person_secret` (plan 5.5): password and PIN hashes, one row per person, server-only. The table
// is not syncable (`TABLES.person_secret.syncable === false`), so `readFilter` answers `none` and
// no hash ever reaches `/sync/*`; the admin API only ever reports whether a hash exists.

import type { SqliteDriver } from "@lkup/schema";

export interface SecretRow {
  person_id: string;
  pin_hash: string | null;
  password_hash: string | null;
  updated_at: number;
}

export function getSecret(db: SqliteDriver, personId: string): SecretRow | undefined {
  return db.get<SecretRow>("SELECT * FROM person_secret WHERE person_id = $id", { id: personId });
}

/** `{ has_password, has_pin }` for every person that has a row; missing = neither. */
export function secretFlags(
  db: SqliteDriver,
): Map<string, { has_password: boolean; has_pin: boolean }> {
  const out = new Map<string, { has_password: boolean; has_pin: boolean }>();
  for (const row of db.all<SecretRow>("SELECT * FROM person_secret")) {
    out.set(row.person_id, {
      has_password: row.password_hash !== null,
      has_pin: row.pin_hash !== null,
    });
  }
  return out;
}

function upsert(
  db: SqliteDriver,
  personId: string,
  column: "password_hash" | "pin_hash",
  value: string | null,
  now: number,
): void {
  db.run(
    `INSERT INTO person_secret (person_id, ${column}, updated_at) VALUES ($id, $value, $now)
     ON CONFLICT(person_id) DO UPDATE SET ${column} = excluded.${column}, updated_at = excluded.updated_at`,
    { id: personId, value, now },
  );
}

export function setPasswordHash(
  db: SqliteDriver,
  personId: string,
  hash: string | null,
  now: number,
): void {
  upsert(db, personId, "password_hash", hash, now);
}

export function setPinHash(
  db: SqliteDriver,
  personId: string,
  hash: string | null,
  now: number,
): void {
  upsert(db, personId, "pin_hash", hash, now);
}
