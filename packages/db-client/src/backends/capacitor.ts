// Native backend: @capacitor-community/sqlite (iOS, Android). Loaded only when the bundle runs in
// a Capacitor shell, so the web build never pulls the plugin into its main chunk.
//
// Not exercised by the unit tests (there is no native runtime on Node); the API calls follow the
// plugin's documented v5+ surface: `run`/`execute` with `transaction=false` (each statement is
// atomic on its own), `executeSet(set, true)` for an atomic batch, `query` rows as objects.

import { CapacitorSQLite, SQLiteConnection } from "@capacitor-community/sqlite";
import type { AsyncSqlite, SqlParams } from "../types.ts";

export async function openCapacitorSqlite(name: string): Promise<AsyncSqlite> {
  const sqlite = new SQLiteConnection(CapacitorSQLite);
  const consistent = (await sqlite.checkConnectionsConsistency()).result === true;
  const exists = (await sqlite.isConnection(name, false)).result === true;
  const db =
    consistent && exists
      ? await sqlite.retrieveConnection(name, false)
      : await sqlite.createConnection(name, false, "no-encryption", 1, false);
  await db.open();
  const values = (params: SqlParams | undefined) => (params ? [...params] : []);
  return {
    async exec(sql) {
      await db.execute(sql, false);
    },
    async run(sql, params) {
      await db.run(sql, values(params), false);
    },
    async all<T>(sql: string, params?: SqlParams): Promise<T[]> {
      const res = await db.query(sql, values(params));
      return (res.values ?? []) as T[];
    },
    async batch(statements) {
      await db.executeSet(
        statements.map((s) => ({ statement: s.sql, values: values(s.params) })),
        true,
      );
    },
    async close() {
      await db.close();
      await sqlite.closeConnection(name, false);
    },
  };
}
