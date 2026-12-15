import type { SqliteDriver } from "./driver.ts";
import { MIGRATIONS, type Migration } from "./migrations.gen.ts";
import { now } from "./time.ts";

export { MIGRATIONS, type Migration };

export interface MigrateResult {
  /** Ids of migrations applied by this call, in order. Empty when the database was current. */
  applied: string[];
}

/**
 * Applies every migration not yet recorded in `schema_migrations`, each in its own
 * transaction, in journal order. Idempotent: a second call applies nothing. Works on an
 * empty database and on one created by an earlier version (only newer ids run).
 */
export function migrate(driver: SqliteDriver, migrations: readonly Migration[] = MIGRATIONS) {
  driver.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
  );
  const done = new Set(
    driver.all<{ id: string }>("SELECT id FROM schema_migrations").map((row) => row.id),
  );
  const applied: string[] = [];
  for (const migration of migrations) {
    if (done.has(migration.id)) continue;
    // A table rebuild (drizzle-kit's `PRAGMA foreign_keys=OFF` … `DROP TABLE` … `RENAME`, e.g.
    // `0027_org_parts`): the PRAGMA is a no-op inside a transaction, so with the keys on the
    // `DROP TABLE` of a table other rows point at fails. SQLite's own recipe: keys off outside the
    // transaction, the rebuild, `foreign_key_check` before the commit, keys back on.
    const rebuild = REBUILD.test(migration.sql);
    const keysOn = rebuild && foreignKeysOn(driver);
    if (keysOn) driver.exec("PRAGMA foreign_keys=OFF");
    try {
      driver.transaction(() => {
        driver.exec(migration.sql);
        if (rebuild) {
          const broken = driver.all<{ table: string }>("PRAGMA foreign_key_check");
          if (broken.length > 0) {
            throw new Error(
              `migration ${migration.id} leaves foreign keys broken in ${[...new Set(broken.map((b) => b.table))].join(", ")}`,
            );
          }
        }
        driver.run("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)", [
          migration.id,
          now(),
        ]);
      });
    } finally {
      if (keysOn) driver.exec("PRAGMA foreign_keys=ON");
    }
    applied.push(migration.id);
  }
  const result: MigrateResult = { applied };
  return result;
}

/** A migration that rebuilds a table the way drizzle-kit writes it. */
const REBUILD = /PRAGMA\s+foreign_keys\s*=\s*OFF/i;

function foreignKeysOn(driver: SqliteDriver): boolean {
  return driver.get<{ foreign_keys: number }>("PRAGMA foreign_keys")?.foreign_keys === 1;
}

/** Ids recorded in `schema_migrations`, in application order. */
export function appliedMigrations(driver: SqliteDriver): string[] {
  const exists = driver.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
  );
  if (!exists) return [];
  return driver
    .all<{ id: string }>("SELECT id FROM schema_migrations ORDER BY applied_at, id")
    .map((row) => row.id);
}
