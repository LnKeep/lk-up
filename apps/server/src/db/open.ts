// Picks the SQLite driver for the current runtime and applies the PRAGMAs from the phase 0 contracts.
import type { SqliteDriver } from "./driver.ts";

// busy_timeout first: switching the journal mode right after a restore can meet a lock that the
// previous connection is still releasing (seen on Linux), and must wait instead of failing.
export const OPEN_PRAGMAS = [
  "PRAGMA busy_timeout=5000",
  "PRAGMA journal_mode=WAL",
  "PRAGMA synchronous=FULL",
  "PRAGMA foreign_keys=ON",
] as const;

export interface OpenOptions {
  /**
   * Open without writing (no PRAGMAs are applied): inspecting a snapshot before a restore, the live
   * database for `lkup backup`. Under Bun a short read-write connection first creates the WAL sidecars
   * (bun-driver.ts, contracts §131): the file may be a WAL-mode database with no `-wal` / `-shm` beside it.
   */
  readonly?: boolean;
}

export async function openDatabase(path: string, options: OpenOptions = {}): Promise<SqliteDriver> {
  const driver = await pickDriver(path, options.readonly === true);
  if (!options.readonly) {
    try {
      for (const pragma of OPEN_PRAGMAS) {
        driver.exec(pragma);
      }
    } catch (err) {
      // A file that is not a database (a half copy) fails here, after the connection exists: close
      // it, or the file stays open and a start cannot put the old database back (Windows cannot
      // delete an open file).
      try {
        driver.close();
      } catch {
        // The original error is the one to report.
      }
      throw err;
    }
  }
  return driver;
}

async function pickDriver(path: string, readonly: boolean): Promise<SqliteDriver> {
  if (typeof Bun !== "undefined") {
    const { createBunSqliteDriver } = await import("./bun-driver.ts");
    return createBunSqliteDriver(path, { readonly });
  }
  const { createBetterSqlite3Driver } = await import("./node-driver.ts");
  return createBetterSqlite3Driver(path, { readonly });
}

/**
 * `meta` records which instance the file belongs to, so a copied database is noticed, and holds the
 * journal exporter's bookkeeping. Created here because it precedes the migrations (phase 0).
 */
export function ensureMeta(
  db: SqliteDriver,
  identity: { instanceId: string },
): { instanceId: string } {
  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  return db.transaction(() => {
    db.run("INSERT OR IGNORE INTO meta (key, value) VALUES ('instance_id', $instance_id)", {
      instance_id: identity.instanceId,
    });
    const row = db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'instance_id'");
    return { instanceId: row?.value ?? identity.instanceId };
  });
}

export function readMeta(db: SqliteDriver, key: string): string | undefined {
  return db.get<{ value: string }>("SELECT value FROM meta WHERE key = $key", { key })?.value;
}

export function writeMeta(db: SqliteDriver, key: string, value: string): void {
  db.run(
    "INSERT INTO meta (key, value) VALUES ($key, $value) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    { key, value },
  );
}
