import Database from "better-sqlite3";
import type { SqliteDriver, SqlParams, SqlValue } from "../driver.ts";

type Bindable = string | number | bigint | Buffer | null;

function toBindable(value: SqlValue): Bindable {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Uint8Array) {
    return Buffer.isBuffer(value)
      ? value
      : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return value;
}

function bind(params: SqlParams | undefined): Bindable[] | Record<string, Bindable> {
  if (params === undefined) return [];
  if (Array.isArray(params)) return (params as ReadonlyArray<SqlValue>).map(toBindable);
  const out: Record<string, Bindable> = {};
  for (const [k, v] of Object.entries(params as Readonly<Record<string, SqlValue>>)) {
    out[k] = toBindable(v);
  }
  return out;
}

/**
 * SqliteDriver over better-sqlite3 (Node). Used by unit tests and by tools that run on Node.
 * The server uses bun:sqlite with the same interface (apps/server/src/db/driver.ts).
 *
 * Opens with `journal_mode=WAL` (skipped for `:memory:`), `synchronous=FULL`, `foreign_keys=ON`.
 * Nested `transaction()` calls use SAVEPOINTs; only the outermost call commits.
 */
export function createBetterSqlite3Driver(path: string): SqliteDriver {
  const db = new Database(path);
  const inMemory = path === ":memory:" || path.startsWith("file::memory:");
  if (!inMemory) db.pragma("journal_mode = WAL");
  db.pragma("synchronous = FULL");
  db.pragma("foreign_keys = ON");

  let depth = 0;

  const driver: SqliteDriver = {
    exec(sql) {
      db.exec(sql);
    },
    run(sql, params) {
      const info = db.prepare(sql).run(bind(params));
      return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
    },
    all<T>(sql: string, params?: SqlParams) {
      return db.prepare(sql).all(bind(params)) as T[];
    },
    get<T>(sql: string, params?: SqlParams) {
      return db.prepare(sql).get(bind(params)) as T | undefined;
    },
    transaction<T>(fn: () => T): T {
      const level = depth;
      const savepoint = `sp_${level}`;
      if (level === 0) db.exec("BEGIN IMMEDIATE");
      else db.exec(`SAVEPOINT ${savepoint}`);
      depth = level + 1;
      try {
        const result = fn();
        if (level === 0) db.exec("COMMIT");
        else db.exec(`RELEASE ${savepoint}`);
        return result;
      } catch (err) {
        if (level === 0) {
          if (db.inTransaction) db.exec("ROLLBACK");
        } else {
          db.exec(`ROLLBACK TO ${savepoint}`);
          db.exec(`RELEASE ${savepoint}`);
        }
        throw err;
      } finally {
        depth = level;
      }
    },
    close() {
      db.close();
    },
  };
  return driver;
}
