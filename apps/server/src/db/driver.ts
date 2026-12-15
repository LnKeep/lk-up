// SQLite driver types come from @lkup/schema (the canonical contract); this module keeps the helpers
// both runtime drivers (bun:sqlite, better-sqlite3) share.
export type { SqliteDriver, SqlParams, SqlValue } from "@lkup/schema";

import type { SqlParams, SqlValue } from "@lkup/schema";

// Conventions both drivers honour:
// - Named parameters are written `$name` in SQL and passed as `{ name: value }` (a `$`, `:` or `@`
//   prefix on the key is accepted and normalised). bun:sqlite silently binds NULL for keys without a
//   prefix and better-sqlite3 rejects keys with one, so the drivers translate.
// - Booleans bind as 1/0; Uint8Array binds as BLOB.
// - `get` returns undefined (not null) when there is no row.
// - `transaction` opens `BEGIN IMMEDIATE` at depth 0 and `SAVEPOINT` when nested; a throwing callback
//   rolls back its own level only and rethrows.

/** Shared SAVEPOINT bookkeeping so both drivers behave identically. */
export function runTransaction<T>(
  depth: { value: number },
  exec: (sql: string) => void,
  fn: () => T,
): T {
  const level = depth.value;
  const savepoint = `cmms_sp_${level}`;
  if (level === 0) {
    exec("BEGIN IMMEDIATE");
  } else {
    exec(`SAVEPOINT ${savepoint}`);
  }
  depth.value = level + 1;
  let committed = false;
  try {
    const result = fn();
    committed = true;
    return result;
  } finally {
    depth.value = level;
    if (committed) {
      exec(level === 0 ? "COMMIT" : `RELEASE ${savepoint}`);
    } else if (level === 0) {
      exec("ROLLBACK");
    } else {
      exec(`ROLLBACK TO ${savepoint}`);
      exec(`RELEASE ${savepoint}`);
    }
  }
}

export function stripParamPrefix(key: string): string {
  return key.startsWith("$") || key.startsWith(":") || key.startsWith("@") ? key.slice(1) : key;
}

export function isPositional(params: SqlParams): params is ReadonlyArray<SqlValue> {
  return Array.isArray(params);
}
