// bun:sqlite implementation of SqliteDriver. Only loaded under Bun (see open.ts).
import { constants, Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import {
  isPositional,
  runTransaction,
  type SqliteDriver,
  type SqlParams,
  type SqlValue,
  stripParamPrefix,
} from "./driver.ts";

/**
 * How many compiled statements one connection keeps. Past it the least recently used one is
 * finalized. Bun's own `db.query()` cache holds 20 and leaves the evicted statements to the garbage
 * collector, so a connection that used more than 20 distinct SQL texts could not be closed: `close()`
 * answered nothing, the file stayed open (on Windows `EBUSY` for a rename, anywhere the WAL stayed
 * and was never checkpointed). The driver therefore prepares its own statements and finalizes every
 * one of them itself (contracts §128.4, review M2).
 */
export const STATEMENT_CACHE_SIZE = 512;

/**
 * A connection that only reads (a snapshot before a restore, the live database for `lkup backup`).
 * bun:sqlite cannot open a WAL-mode file read-only unless its `-wal` and `-shm` sit beside it:
 * `SQLITE_OPEN_READONLY` ends in "unable to open database file" at the first statement, where
 * better-sqlite3 reads the same file. A `pre-restore-*.db` and the database of a stopped server have
 * no sidecars. So a read-write connection (no CREATE: a missing file still fails) opens first and
 * reads the journal mode, which creates the sidecars; the real read-only connection then opens and
 * the primer closes — not the last connection, so the sidecars stay. Read-only stays SQLite's own:
 * a write is "attempt to write a readonly database", `VACUUM INTO` (the CLI's snapshot) is allowed.
 * A rollback-mode file (a snapshot) gets no sidecars; a file the process may not write skips the
 * primer (contracts §131). The read-only connection leaves an empty `-wal` and a `-shm` behind.
 */
function openReadOnly(path: string): Database {
  let primer: Database | null = null;
  try {
    primer = new Database(path, constants.SQLITE_OPEN_READWRITE);
    primer.exec("PRAGMA journal_mode");
  } catch {
    primer?.close();
    primer = null;
  }
  const db = new Database(path, { readonly: true, strict: false });
  primer?.close(true);
  return db;
}

export function createBunSqliteDriver(
  path: string,
  options: { readonly?: boolean } = {},
): SqliteDriver {
  const db = options.readonly
    ? openReadOnly(path)
    : new Database(path, { create: true, strict: false });
  const depth = { value: 0 };
  // A Map keeps insertion order: the first key is the least recently used.
  const statements = new Map<string, Statement>();
  let closed = false;

  const statement = (sql: string): Statement => {
    const known = statements.get(sql);
    if (known !== undefined) {
      statements.delete(sql);
      statements.set(sql, known);
      return known;
    }
    const made = db.prepare(sql);
    statements.set(sql, made);
    if (statements.size > STATEMENT_CACHE_SIZE) {
      const oldest = statements.keys().next().value;
      if (oldest !== undefined) {
        statements.get(oldest)?.finalize();
        statements.delete(oldest);
      }
    }
    return made;
  };

  const bind = (params: SqlParams | undefined): SQLQueryBindings[] => {
    if (params === undefined) {
      return [];
    }
    if (isPositional(params)) {
      return params as SqlValue[] as SQLQueryBindings[];
    }
    // bun:sqlite requires the prefix on the key; keys without one bind nothing (NULL) silently.
    const named: Record<string, SqlValue> = {};
    for (const [key, value] of Object.entries(params)) {
      named[`$${stripParamPrefix(key)}`] = value;
    }
    return [named as SQLQueryBindings];
  };

  return {
    exec(sql) {
      db.exec(sql);
    },
    run(sql, params) {
      const result = statement(sql).run(...bind(params));
      return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
    },
    all<T>(sql: string, params?: SqlParams): T[] {
      return statement(sql).all(...bind(params)) as T[];
    },
    get<T>(sql: string, params?: SqlParams): T | undefined {
      const row = statement(sql).get(...bind(params)) as T | null;
      return row ?? undefined;
    },
    transaction(fn) {
      return runTransaction(depth, (sql) => db.exec(sql), fn);
    },
    close() {
      if (closed) {
        return;
      }
      // Every statement is finalized first: an open one would keep the connection alive. The close
      // then reports a failure (`throwOnError`) instead of leaving the file open and the WAL behind.
      for (const prepared of statements.values()) {
        prepared.finalize();
      }
      statements.clear();
      db.close(true);
      closed = true;
    },
  };
}
