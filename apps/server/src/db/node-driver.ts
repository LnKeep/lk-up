// better-sqlite3 implementation of SqliteDriver: unit tests (vitest on Node) and any runtime where
// bun:sqlite is unavailable. The module is imported lazily so the Bun binary never needs the native addon.
import type BetterSqlite3 from "better-sqlite3";
import {
  isPositional,
  runTransaction,
  type SqliteDriver,
  type SqlParams,
  type SqlValue,
  stripParamPrefix,
} from "./driver.ts";

type BindValue = string | number | bigint | Buffer | null;

export async function createBetterSqlite3Driver(
  path: string,
  options: { readonly?: boolean } = {},
): Promise<SqliteDriver> {
  const mod = await import("better-sqlite3");
  const Database = mod.default;
  return wrapBetterSqlite3(new Database(path, options.readonly ? { readonly: true } : {}));
}

export function wrapBetterSqlite3(db: BetterSqlite3.Database): SqliteDriver {
  const depth = { value: 0 };
  const statements = new Map<string, BetterSqlite3.Statement>();

  const prepare = (sql: string): BetterSqlite3.Statement => {
    let stmt = statements.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      statements.set(sql, stmt);
    }
    return stmt;
  };

  const bind = (params: SqlParams | undefined): unknown[] => {
    if (params === undefined) {
      return [];
    }
    if (isPositional(params)) {
      return params.map(toBindValue);
    }
    // better-sqlite3 wants the key without the `$` prefix.
    const named: Record<string, BindValue> = {};
    for (const [key, value] of Object.entries(params)) {
      named[stripParamPrefix(key)] = toBindValue(value);
    }
    return [named];
  };

  return {
    exec(sql) {
      db.exec(sql);
    },
    run(sql, params) {
      const result = prepare(sql).run(...bind(params));
      return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
    },
    all<T>(sql: string, params?: SqlParams): T[] {
      return prepare(sql).all(...bind(params)) as T[];
    },
    get<T>(sql: string, params?: SqlParams): T | undefined {
      return prepare(sql).get(...bind(params)) as T | undefined;
    },
    transaction(fn) {
      return runTransaction(depth, (sql) => db.exec(sql), fn);
    },
    close() {
      statements.clear();
      db.close();
    },
  };
}

function toBindValue(value: SqlValue): BindValue {
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return value;
}
