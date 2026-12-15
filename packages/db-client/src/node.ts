// Node backend (`@lkup/db-client/node`): better-sqlite3 through the driver `@lkup/schema` ships.
// For unit tests and for tools that run on Node (the e2e stand's emulated nodes).

import { createBetterSqlite3Driver } from "@lkup/schema/drivers/better-sqlite3";
import { SqlClientDb, type SqlClientDbOptions } from "./sql-db.ts";
import type { AsyncSqlite, ClientDb } from "./types.ts";

export function nodeSqlite(path: string): AsyncSqlite {
  const driver = createBetterSqlite3Driver(path);
  return {
    async exec(sql) {
      driver.exec(sql);
    },
    async run(sql, params) {
      driver.run(sql, params);
    },
    async all<T>(sql: string, params?: readonly (string | number | null)[]): Promise<T[]> {
      return driver.all<T>(sql, params);
    },
    async batch(statements) {
      driver.transaction(() => {
        for (const s of statements) driver.run(s.sql, s.params);
      });
    },
    async close() {
      driver.close();
    },
  };
}

/** Opens (or creates) the client database at `path`; `:memory:` for throwaway tests. */
export function openNodeClientDb(
  path = ":memory:",
  opts: Omit<SqlClientDbOptions, "persistent"> = {},
): Promise<ClientDb> {
  return SqlClientDb.open(nodeSqlite(path), "node", { ...opts, persistent: path !== ":memory:" });
}
